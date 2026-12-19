/**
 * The universal `Machine` implementation and the boot orchestration shared by
 * every platform runtime.
 */

import {
	BootError,
	type CreateKernelOptions,
	type DiskSpec,
	type DistroSource,
	decodeSnapshot,
	encodeSnapshot,
	type Fs,
	FsError,
	type KernelHandle,
	type KernelSnapshot,
	MAX_CPUS,
	MountError,
	type NetBackend,
	type NetPolicy,
	type Pty,
	type PtyEnd,
	PtyError,
	policyBackend,
	SnapshotCommitError,
	type SnapshotOptions,
	type Subprocess,
} from "unkernel";
import { managedBackend } from "./backend.ts";
import { MachineError } from "./errors.ts";
import { createFsApi, normalizeMounts } from "./fs.ts";
import { policyFor } from "./policy.ts";
import type {
	Runtime,
	RuntimeDownloadProgress,
	RuntimeEndpointTarget,
	RuntimeStorageLease,
	RuntimeStorageOpenContext,
	StorageMetadata,
} from "./runtime.ts";
import {
	type OfficialTemplateName,
	type StorageOption,
	storageNameFor,
	type TemplateBase,
	type TemplateRef,
	templateBase,
	templateLabel,
	validateStorageName,
	validateTemplateRef,
} from "./templates.ts";
import type {
	BootOptions,
	Endpoint,
	ExecOptions,
	ExecResult,
	ExitStatus,
	Machine,
	MachineConstructor,
	MachineInfo,
	MachineState,
	Process,
	ProgressEvent,
	ProgressStage,
	ShellOptions,
	Snapshot,
	SpawnOptions,
	Terminal,
} from "./types.ts";

const MIN_MEMORY_MIB = 64;
const MAX_MEMORY_MIB = 65536;
/** How long `stop()` waits for a graceful poweroff before forcing a stop. */
export const STOP_GRACE_MS = 2000;
const POWEROFF_COMMAND =
	"echo poweroff > /run/kw-shutdown 2>/dev/null; sudo -n poweroff >/dev/null 2>&1 || poweroff >/dev/null 2>&1";
/**
 * Drop the guest's page/dentry/inode caches (Linux `/proc/sys/vm/drop_caches`).
 * The base shell is root, so the first write succeeds; distro images run as a
 * normal user with passwordless sudo, so the sudo fallback writes it.
 */
const SYNC_MOUNTS_COMMAND =
	"echo 3 > /proc/sys/vm/drop_caches || sudo -n sh -c 'echo 3 > /proc/sys/vm/drop_caches'";

type Emit = (stage: ProgressStage, detail?: string) => void;

interface NormalizedBoot {
	/** Requested template; undefined resumes from storage or defaults to @nocket/base. */
	template: TemplateRef | undefined;
	memoryMiB: number;
	cpus: number;
	storage: StorageOption;
	net: "auto" | "off" | NetBackend;
	policy: NetPolicy | undefined;
	onProgress: ((event: ProgressEvent) => void) | undefined;
}

interface RuntimeState {
	kernel: KernelHandle;
	distro: DistroSource | undefined;
	disks: DiskSpec[];
	storageName: string | undefined;
	storageBase: TemplateBase | undefined;
	storageTemplate: OfficialTemplateName | "custom" | undefined;
	storageLease: RuntimeStorageLease | undefined;
	netMode: "on" | "off" | "custom";
	makeNet: () => NetBackend | undefined;
	memoryMiB: number;
	cpus: number;
	label: string;
}

interface LiveContext {
	runtime: Runtime;
	boot: NormalizedBoot;
	mounts: Map<string, Fs>;
	kernelMounts: Record<string, Fs>;
	kernel: KernelHandle;
	distro: DistroSource | undefined;
	disks: DiskSpec[];
	storageName: string | undefined;
	storageBase: TemplateBase | undefined;
	storageTemplate: OfficialTemplateName | "custom" | undefined;
	storageLease: RuntimeStorageLease | undefined;
	netMode: "on" | "off" | "custom";
	makeNet: () => NetBackend | undefined;
	memoryMiB: number;
	cpus: number;
	state: MachineState;
	endpoints: Set<Endpoint>;
	label: string;
}

interface ErrorContext {
	action:
		| "boot"
		| "template"
		| "restore"
		| "exec"
		| "spawn"
		| "shell"
		| "expose"
		| "storage"
		| "snapshot";
	file?: string;
	timedOut?: boolean;
	aborted?: boolean;
	/** The explicit maxOutputBytes limit, when set, for the ENOBUFS hint. */
	maxOutputBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Read AbortSignal.aborted through a call so control-flow narrowing cannot freeze it. */
function isAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

function unsupportedStorage(runtime: Runtime): MachineError {
	return new MachineError(
		"E_UNSUPPORTED",
		`persistent storage is not supported on ${runtime.name}`,
		{
			hint: 'Use storage: "ephemeral" (the default). Persistent storage on this platform arrives in a later milestone.',
		},
	);
}

function optionError(message: string, hint?: string): MachineError {
	return new MachineError("E_OPTION", message, hint === undefined ? {} : { hint });
}

function createEmit(onProgress: ((event: ProgressEvent) => void) | undefined): Emit {
	return (stage, detail) => {
		if (onProgress === undefined) {
			return;
		}
		try {
			onProgress(detail === undefined ? { stage } : { stage, detail });
		} catch {
			// A progress listener must never break boot or leak a kernel.
		}
	};
}

function formatDownload(progress: RuntimeDownloadProgress): string | undefined {
	if (progress.done === true) {
		return progress.cached === true ? "cached" : "downloaded";
	}
	if (
		typeof progress.loaded === "number" &&
		typeof progress.total === "number" &&
		progress.total > 0
	) {
		return `${Math.floor((progress.loaded / progress.total) * 100)}%`;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

function abortError(context: ErrorContext, cause?: unknown): MachineError {
	if (context.timedOut === true) {
		return new MachineError("E_TIMEOUT", `command timed out`, {
			hint: "Increase timeout, or use spawn() for long-running programs.",
			cause,
		});
	}
	return new MachineError("E_ABORTED", "operation aborted", { cause });
}

function toMachineError(error: unknown, context: ErrorContext): MachineError {
	if (error instanceof MachineError) {
		return error;
	}
	if (context.timedOut === true) {
		return abortError(context);
	}
	if (context.aborted === true) {
		return abortError(context);
	}
	if (context.action === "storage") {
		return new MachineError("E_STORAGE", `storage error: ${messageOf(error)}`, {
			hint: "Check permissions of the cache directory (NOCKET_CACHE_DIR) and the storage files.",
			cause: error,
		});
	}
	if (error instanceof PtyError) {
		return mapPtyError(error, context);
	}
	if (error instanceof BootError) {
		const message = error.message;
		if (context.action === "restore") {
			return new MachineError("E_SNAPSHOT", `cannot restore snapshot: ${message}`, {
				hint: "Snapshots need the same engine, devices, CPU count, mounts and unchanged disks they were taken with.",
				cause: error,
			});
		}
		if (error.stage === "support") {
			return new MachineError("E_UNSUPPORTED", `this engine cannot boot a machine: ${message}`, {
				hint: ENGINE_HINT,
				cause: error,
			});
		}
		return new MachineError("E_BOOT", `failed to boot the machine: ${message}`, {
			hint: "Check memoryMiB, cpus and the template; the engine must support WebAssembly JSPI.",
			cause: error,
		});
	}
	if (error instanceof SnapshotCommitError) {
		return new MachineError("E_SNAPSHOT", `cannot save snapshot: ${error.message}`, {
			cause: error,
		});
	}
	if (error instanceof MountError) {
		if (context.action === "restore") {
			return new MachineError(
				"E_SNAPSHOT",
				`cannot restore snapshot: mount failed: ${error.message}`,
				{
					cause: error,
				},
			);
		}
		return new MachineError("E_IO", `mount failed: ${error.message}`, { cause: error });
	}
	if (error instanceof FsError) {
		return new MachineError("E_IO", `filesystem error: ${error.message}`, { cause: error });
	}
	if (isRecord(error) && error.name === "DistroFetchError") {
		const offline = error.offline === true;
		return new MachineError("E_TEMPLATE", `cannot download the alpine image: ${messageOf(error)}`, {
			hint: offline
				? "No network connection and no cached image. Connect once, or pass template: { path } / { url }."
				: "Try again, or pass template: { path } / { url }.",
			cause: error,
		});
	}
	if (error instanceof Error && error.name === "AbortError") {
		return abortError(context, error);
	}
	if (error instanceof Error && error.name === "TimeoutError") {
		return new MachineError("E_TIMEOUT", "operation timed out", { cause: error });
	}
	if (error instanceof RangeError) {
		return new MachineError("E_OPTION", `invalid argument: ${error.message}`, { cause: error });
	}
	return new MachineError("E_INTERNAL", `unexpected error: ${messageOf(error)}`, { cause: error });
}

const ENGINE_HINT =
	"nocket needs WebAssembly JSPI: Node.js >= 24.20, Chrome/Edge 137+, Firefox 153+, or Safari 27+ (iOS/iPadOS 27+).";

function mapPtyError(error: PtyError, context: ErrorContext): MachineError {
	switch (error.code) {
		case "EREMOTE": {
			if (error.stage === "exec" && error.guestCode === "ENOENT") {
				const name = context.file ?? "program";
				return new MachineError("E_NOT_FOUND", `command not found: ${name}`, {
					hint: "Check the name, or install it first (in @nocket/alpine: /etc/kw-apk-enable, then sudo apk add …).",
					cause: error,
				});
			}
			if (error.stage === "chdir") {
				return new MachineError("E_NOT_FOUND", `working directory not found: ${error.message}`, {
					hint: "Pass an existing absolute cwd, for example /work.",
					cause: error,
				});
			}
			if (error.stage === "user") {
				return new MachineError(
					"E_OPTION",
					`unknown guest user: ${error.message.replace(/^kwtty: no user /, "")}`,
					{
						cause: error,
					},
				);
			}
			return new MachineError("E_IO", `guest error: ${error.message}`, { cause: error });
		}
		case "ABORTED":
			return abortError(context, error);
		case "ETIMEDOUT":
			return new MachineError("E_TIMEOUT", "the guest terminal server did not respond", {
				hint: "The machine may still be booting, or has no kwtty.",
				cause: error,
			});
		case "ENODEV":
			return new MachineError(
				"E_UNSUPPORTED",
				"the guest terminal (vsock) is disabled on this machine",
				{
					cause: error,
				},
			);
		case "ECONNREFUSED":
		case "ECONNRESET":
		case "ECONNABORTED":
		case "EPROTO":
			return new MachineError("E_NETWORK", `cannot reach the guest server: ${error.message}`, {
				hint: "Start the server inside the guest first, then call expose() again.",
				cause: error,
			});
		case "ENOENT":
			return new MachineError("E_NOT_FOUND", error.message, { cause: error });
		case "ENOBUFS": {
			const limit =
				context.maxOutputBytes !== undefined
					? `${context.maxOutputBytes} bytes`
					: "64 MiB (the default)";
			return new MachineError("E_IO", `command output exceeded the limit; the program was killed`, {
				hint: `stdout or stderr exceeded maxOutputBytes (${limit} each). Raise maxOutputBytes, or use spawn() and truncate the streams yourself.`,
				cause: error,
			});
		}
		default:
			return new MachineError(
				"E_INTERNAL",
				`guest terminal error (${error.code}): ${error.message}`,
				{
					cause: error,
				},
			);
	}
}

// ---------------------------------------------------------------------------
// Option normalization and argument parsing
// ---------------------------------------------------------------------------

function normalizeBoot(options: BootOptions | undefined): NormalizedBoot {
	if (options !== undefined && !isRecord(options)) {
		throw optionError("boot options must be an object");
	}
	const raw: Record<string, unknown> = (options ?? {}) as Record<string, unknown>;
	const unknownKeys = Object.keys(raw).filter((key) => !BOOT_KEYS.has(key));
	if (unknownKeys.length > 0) {
		throw optionError(
			`unknown boot option(s): ${unknownKeys.join(", ")}`,
			`Allowed options: ${[...BOOT_KEYS].join(", ")}.`,
		);
	}
	const template = raw.template === undefined ? undefined : validateTemplateRef(raw.template);

	const memoryMiB = raw.memoryMiB === undefined ? 512 : raw.memoryMiB;
	if (
		typeof memoryMiB !== "number" ||
		!Number.isInteger(memoryMiB) ||
		memoryMiB < MIN_MEMORY_MIB ||
		memoryMiB > MAX_MEMORY_MIB
	) {
		throw optionError(
			`memoryMiB must be an integer between ${MIN_MEMORY_MIB} and ${MAX_MEMORY_MIB}`,
			"Example: memoryMiB: 512.",
		);
	}
	const cpus = raw.cpus === undefined ? 1 : raw.cpus;
	if (typeof cpus !== "number" || !Number.isInteger(cpus) || cpus < 1 || cpus > MAX_CPUS) {
		throw optionError(`cpus must be an integer between 1 and ${MAX_CPUS}`, "Example: cpus: 2.");
	}

	let storage: StorageOption;
	if (raw.storage === undefined) {
		storage = "ephemeral";
	} else if (raw.storage === "ephemeral" || raw.storage === "persist") {
		storage = raw.storage;
	} else if (isRecord(raw.storage) && typeof raw.storage.name === "string") {
		const extra = Object.keys(raw.storage).filter((key) => key !== "name");
		if (extra.length > 0) {
			throw optionError(
				`unknown storage field(s): ${extra.join(", ")}`,
				"storage objects only accept a name.",
			);
		}
		storage = { name: validateStorageName(raw.storage.name) };
	} else {
		throw optionError(
			'storage must be "ephemeral", "persist" or { name }',
			'Example: storage: "persist" or storage: { name: "work" }.',
		);
	}

	let net: "auto" | "off" | NetBackend;
	if (raw.net === undefined || raw.net === "auto" || raw.net === "off") {
		net = raw.net ?? "auto";
	} else if (
		isRecord(raw.net) &&
		typeof raw.net.connect === "function" &&
		typeof raw.net.lookup === "function"
	) {
		net = raw.net as unknown as NetBackend;
	} else {
		throw optionError(
			'net must be "auto", "off" or a NetBackend',
			"A NetBackend is an object with connect() and lookup() methods.",
		);
	}

	const policy = raw.policy === undefined ? undefined : policyFor(raw.policy as NetPolicy);
	if (raw.onProgress !== undefined && typeof raw.onProgress !== "function") {
		throw optionError("onProgress must be a function");
	}
	if (raw.signal !== undefined && !isAbortSignalLike(raw.signal)) {
		throw optionError("signal must be an AbortSignal");
	}

	return {
		template,
		memoryMiB,
		cpus,
		storage,
		net,
		policy,
		onProgress: raw.onProgress as ((event: ProgressEvent) => void) | undefined,
	};
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
	return (
		isRecord(value) &&
		typeof value.aborted === "boolean" &&
		typeof value.addEventListener === "function" &&
		typeof value.removeEventListener === "function"
	);
}

const BOOT_KEYS = new Set([
	"template",
	"memoryMiB",
	"cpus",
	"storage",
	"net",
	"policy",
	"mounts",
	"onProgress",
	"signal",
]);
const RUN_KEYS = new Set(["cwd", "env", "user"]);
const EXEC_KEYS = new Set(["cwd", "env", "user", "input", "maxOutputBytes", "timeout", "signal"]);
const SHELL_KEYS = new Set(["cwd", "env", "user", "cols", "rows", "term"]);

function rejectUnknownKeys(
	options: Record<string, unknown>,
	allowed: Set<string>,
	action: string,
): void {
	const unknown = Object.keys(options).filter((key) => !allowed.has(key));
	if (unknown.length > 0) {
		throw optionError(
			`${action}: unknown option(s): ${unknown.join(", ")}`,
			`Allowed options: ${[...allowed].join(", ")}.`,
		);
	}
}

function validateRunOptions(
	options: unknown,
	allowed: Set<string>,
	action: string,
): { cwd: string; env: Record<string, string> | undefined; user: string | number | undefined } {
	if (options !== undefined && !isRecord(options)) {
		throw optionError(`${action}: options must be an object`);
	}
	const raw = options ?? {};
	rejectUnknownKeys(raw, allowed, action);
	const cwd = raw.cwd ?? "/work";
	if (typeof cwd !== "string" || cwd.length === 0 || !cwd.startsWith("/")) {
		throw optionError(`${action}: cwd must be an absolute guest path`, 'Example: cwd: "/work".');
	}
	if (cwd.includes("\0")) {
		throw optionError(`${action}: cwd must not contain NUL bytes`);
	}
	let env: Record<string, string> | undefined;
	if (raw.env !== undefined) {
		if (
			!isRecord(raw.env) ||
			Object.entries(raw.env).some(
				([key, value]) =>
					typeof value !== "string" ||
					key.length === 0 ||
					key.includes("=") ||
					key.includes("\0") ||
					value.includes("\0"),
			)
		) {
			throw optionError(
				`${action}: env must be an object of string values (non-empty keys without "=" or NUL)`,
				'Example: env: { NODE_ENV: "production" }.',
			);
		}
		env = raw.env as Record<string, string>;
	}
	let user: string | number | undefined;
	if (raw.user !== undefined) {
		if (
			typeof raw.user === "number"
				? !Number.isInteger(raw.user) || raw.user < 0
				: typeof raw.user !== "string" || raw.user.length === 0 || raw.user.includes("\0")
		) {
			throw optionError(`${action}: user must be a non-empty name or a non-negative integer uid`);
		}
		user = raw.user as string | number;
	}
	return { cwd, env, user };
}

interface CommandCall {
	file: string;
	args: readonly string[];
	options: unknown;
}

function normalizeCommand(
	first: unknown,
	second: unknown,
	third: unknown,
	action: string,
): CommandCall {
	if (typeof first !== "string" || first.length === 0) {
		throw optionError(`${action}: command must be a non-empty string`);
	}
	if (Array.isArray(second)) {
		for (const arg of second) {
			if (typeof arg !== "string") {
				throw optionError(`${action}: every argument must be a string`);
			}
		}
		if (third !== undefined && !isRecord(third)) {
			throw optionError(`${action}: options must be an object`);
		}
		return { file: first, args: [...(second as string[])], options: third };
	}
	if (third !== undefined) {
		throw optionError(
			`${action}: options as the third argument require an argument array`,
			`Call ${action}("${first}", [], options) or ${action}("${first}", options).`,
		);
	}
	if (second !== undefined && !isRecord(second)) {
		throw optionError(`${action}: options must be an object`);
	}
	return { file: "sh", args: ["-lc", first], options: second };
}

function mapExit(end: PtyEnd): ExitStatus {
	switch (end.type) {
		case "exit":
			return { exitCode: end.code, signal: null };
		case "signal":
			return { exitCode: null, signal: end.signal };
		default:
			return { exitCode: null, signal: null };
	}
}

interface AbortScope {
	signal: AbortSignal | undefined;
	timedOut(): boolean;
	aborted(): boolean;
	cleanup(): void;
}

function createAbortScope(
	timeout: number | undefined,
	external: AbortSignal | undefined,
): AbortScope {
	if (timeout === undefined && external === undefined) {
		return {
			signal: undefined,
			timedOut: () => false,
			aborted: () => false,
			cleanup() {},
		};
	}
	const controller = new AbortController();
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = (): void => {
		controller.abort(external?.reason);
	};
	if (external !== undefined) {
		if (external.aborted) {
			controller.abort(external.reason);
		} else {
			external.addEventListener("abort", onAbort, { once: true });
		}
	}
	if (timeout !== undefined && !controller.signal.aborted) {
		timer = setTimeout(() => {
			if (controller.signal.aborted) {
				return;
			}
			timedOut = true;
			controller.abort(new Error(`timeout after ${timeout} ms`));
		}, timeout);
	}
	return {
		signal: controller.signal,
		timedOut: () => timedOut,
		aborted: () => timedOut || controller.signal.aborted,
		cleanup() {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			external?.removeEventListener("abort", onAbort);
		},
	};
}

// ---------------------------------------------------------------------------
// Exec helpers
// ---------------------------------------------------------------------------

interface TextExecOptions {
	cwd?: string;
	env?: Record<string, string>;
	user?: string | number;
	input?: string | Uint8Array;
	maxBuffer?: number;
	signal?: AbortSignal;
}

interface TextExecResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal: number | null;
}

/** Run a guest program and return its UTF-8 result (the SDK's default encoding). */
async function execText(
	kernel: KernelHandle,
	file: string,
	args: readonly string[],
	options: TextExecOptions = {},
): Promise<TextExecResult> {
	const result = await kernel.exec(file, args, options);
	return result as unknown as TextExecResult;
}

function kernelFacts(
	kernel: KernelHandle,
	fallbackCpus: number,
): { memoryMiB: number; cpus: number } {
	let memoryMiB = 0;
	try {
		memoryMiB = Math.round(kernel.memoryMiB);
	} catch {
		memoryMiB = 0;
	}
	let cpus = fallbackCpus;
	try {
		const stats = kernel.stats();
		if (typeof stats.cpus === "number" && stats.cpus > 0) {
			cpus = stats.cpus;
		}
	} catch {
		// Keep the fallback when stats are unavailable (e.g. a stopped fake kernel).
	}
	return { memoryMiB, cpus };
}

function buildCreateKernelOptions(
	state: Pick<RuntimeState, "distro" | "disks" | "makeNet">,
	extra: {
		memoryMiB?: number;
		cpus?: number;
		kernelMounts: Record<string, Fs>;
		signal?: AbortSignal;
	},
): CreateKernelOptions {
	const net = state.makeNet();
	const options: CreateKernelOptions = { mounts: extra.kernelMounts };
	if (state.distro !== undefined) {
		options.distro = state.distro;
	}
	if (state.disks.length > 0) {
		options.disks = state.disks;
	}
	if (net !== undefined) {
		options.net = net;
	}
	if (extra.memoryMiB !== undefined) {
		options.memoryMiB = extra.memoryMiB;
	}
	if (extra.cpus !== undefined) {
		options.cpus = extra.cpus;
	}
	if (extra.signal !== undefined) {
		options.signal = extra.signal;
	}
	return options;
}

function storageOpenContext(runtime: Runtime, boot: NormalizedBoot): RuntimeStorageOpenContext {
	const customBackend = typeof boot.net === "object";
	const policyOnBackend =
		boot.policy !== undefined &&
		boot.net !== "off" &&
		(typeof boot.net === "object" ||
			(boot.net === "auto" && typeof runtime.defaultNet === "function"));
	return { customNet: customBackend || policyOnBackend };
}

async function prepareRuntimeState(
	runtime: Runtime,
	boot: NormalizedBoot,
	kernelMounts: Record<string, Fs>,
	emit: Emit,
	signal: AbortSignal | undefined,
): Promise<RuntimeState> {
	let template: TemplateRef;
	if (boot.template !== undefined) {
		template = boot.template;
	} else if (boot.storage === "ephemeral" || boot.storage === "persist") {
		template = "@nocket/base";
	} else {
		// Named storage without an explicit template: resume the storage's template.
		const name = boot.storage.name;
		if (!runtime.supports.storage || runtime.storage === undefined) {
			throw unsupportedStorage(runtime);
		}
		let existing: StorageMetadata | undefined;
		try {
			existing = await runtime.storage.inspect(name);
		} catch (error) {
			throw toMachineError(error, { action: "storage" });
		}
		if (existing === undefined) {
			template = "@nocket/base";
		} else if (existing.template === "custom") {
			throw new MachineError(
				"E_STORAGE",
				`storage "${name}" was created from a custom distro image`,
				{
					hint: "Pass the same template (its { url } or { path }) again to use this storage.",
				},
			);
		} else {
			template = existing.template;
		}
	}

	const base = templateBase(template);
	const label = templateLabel(template);
	const storageName = storageNameFor(boot.storage, template);
	if (storageName !== undefined && (!runtime.supports.storage || runtime.storage === undefined)) {
		throw unsupportedStorage(runtime);
	}

	if (isAborted(signal)) {
		throw new MachineError("E_ABORTED", "operation aborted");
	}
	emit("template", label);

	const templateName: OfficialTemplateName | "custom" =
		base === "custom" ? "custom" : (template as OfficialTemplateName);

	// Open (and lock) the storage before any download so that a template/base
	// mismatch or a busy storage fails fast without touching the network.
	let storageLease: RuntimeStorageLease | undefined;
	let disks: DiskSpec[] = [];
	if (storageName !== undefined) {
		const storage = runtime.storage;
		if (storage === undefined) {
			throw unsupportedStorage(runtime);
		}
		try {
			storageLease = await storage.open(
				storageName,
				{ base, template: templateName },
				storageOpenContext(runtime, boot),
			);
		} catch (error) {
			throw toMachineError(error, { action: "storage" });
		}
		disks = storageLease.disks;
	}

	try {
		let distro: DistroSource | undefined;
		if (template === "@nocket/alpine") {
			try {
				distro = await runtime.resolveDistro(
					"alpine",
					(progress) => {
						const detail = formatDownload(progress);
						if (detail !== undefined) {
							emit("download", detail);
						}
					},
					signal,
				);
			} catch (error) {
				throw toMachineError(error, { action: "template", aborted: isAborted(signal) });
			}
			if (isAborted(signal)) {
				throw new MachineError("E_ABORTED", "operation aborted");
			}
			if (distro === undefined) {
				throw new MachineError(
					"E_TEMPLATE",
					'the "alpine" distro image is not available on this platform',
					{
						hint: 'In the browser pass template: { url: "https://…/alpine.erofs" }, or use template: "@nocket/base".',
					},
				);
			}
		} else if (typeof template === "object") {
			distro =
				"url" in template
					? {
							kind: "http",
							url: template.url,
							...(template.sha256 !== undefined ? { sha256: template.sha256 } : {}),
						}
					: template.path;
		}

		// A user-supplied NetBackend is wrapped per kernel in a managed facade: the
		// engine closes the facade when a kernel exits without closing the user's
		// backend, so restore() and reset() can reuse it. Default backends are
		// created fresh for every kernel instead.
		const makeNet = (): NetBackend | undefined => {
			let backend: NetBackend | undefined;
			if (boot.net === "auto") {
				backend = runtime.defaultNet?.();
			} else if (boot.net !== "off") {
				backend = managedBackend(boot.net);
			}
			if (backend !== undefined && boot.policy !== undefined) {
				backend = policyBackend(backend, boot.policy);
			}
			return backend;
		};

		const netMode: "on" | "off" | "custom" =
			typeof boot.net === "object"
				? "custom"
				: boot.net === "off"
					? "off"
					: typeof runtime.defaultNet === "function"
						? "on"
						: "off";

		emit("boot", label);
		let kernel: KernelHandle;
		try {
			kernel = await runtime.createKernel(
				buildCreateKernelOptions(
					{ distro, disks, makeNet },
					{
						memoryMiB: boot.memoryMiB,
						cpus: boot.cpus,
						kernelMounts,
						...(signal !== undefined ? { signal } : {}),
					},
				),
			);
		} catch (error) {
			throw toMachineError(error, { action: "boot", aborted: isAborted(signal) });
		}

		const facts = kernelFacts(kernel, boot.cpus);
		return {
			kernel,
			distro,
			disks,
			storageName,
			storageBase: storageName !== undefined ? base : undefined,
			storageTemplate: storageName !== undefined ? templateName : undefined,
			storageLease,
			netMode,
			makeNet,
			memoryMiB: facts.memoryMiB,
			cpus: facts.cpus,
			label,
		};
	} catch (error) {
		await storageLease?.release().catch(() => undefined);
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Machine
// ---------------------------------------------------------------------------

function fallbackEndpoint(kernel: KernelHandle, port: number): Endpoint {
	let closed = false;
	return {
		port,
		fetch: async (path = "/", init) => {
			if (closed) {
				throw optionError("endpoint is closed");
			}
			const suffix = path === "" ? "/" : path.startsWith("/") ? path : `/${path}`;
			try {
				return await kernel.fetch(`http://guest:${port}${suffix}`, init);
			} catch (error) {
				throw toMachineError(error, { action: "expose" });
			}
		},
		close: async () => {
			closed = true;
		},
	};
}

function createMachineClass(runtime: Runtime): MachineConstructor {
	return class BoundMachine implements Machine {
		#ctx: LiveContext;
		#queue: Promise<void> = Promise.resolve();
		/** Settled when the most recently held storage lease finished releasing. */
		#leaseReleased: Promise<void> = Promise.resolve();

		private constructor(ctx: LiveContext) {
			this.#ctx = ctx;
			this.#watch(ctx.kernel);
		}

		static async boot(options?: BootOptions): Promise<Machine> {
			const boot = normalizeBoot(options);
			const signal = options?.signal;
			if (isAborted(signal)) {
				throw new MachineError("E_ABORTED", "boot aborted", {
					hint: "The AbortSignal was already aborted.",
				});
			}
			const { mounts, kernelMounts } = normalizeMounts(options?.mounts);
			const emit = createEmit(boot.onProgress);
			emit("support");
			let support: Awaited<ReturnType<Runtime["checkSupport"]>>;
			try {
				support = await runtime.checkSupport();
			} catch (error) {
				throw toMachineError(error, { action: "boot" });
			}
			if (!support.ok) {
				throw new MachineError(
					"E_UNSUPPORTED",
					`this engine cannot run nocket${support.problems.length > 0 ? `: ${support.problems.join("; ")}` : ""}`,
					{ hint: ENGINE_HINT },
				);
			}
			if (isAborted(signal)) {
				throw new MachineError("E_ABORTED", "boot aborted");
			}
			const state = await prepareRuntimeState(runtime, boot, kernelMounts, emit, signal);
			const ctx: LiveContext = {
				runtime,
				boot,
				mounts,
				kernelMounts,
				kernel: state.kernel,
				distro: state.distro,
				disks: state.disks,
				storageName: state.storageName,
				storageBase: state.storageBase,
				storageTemplate: state.storageTemplate,
				storageLease: state.storageLease,
				netMode: state.netMode,
				makeNet: state.makeNet,
				memoryMiB: state.memoryMiB,
				cpus: state.cpus,
				state: "running",
				endpoints: new Set(),
				label: state.label,
			};
			const machine = new BoundMachine(ctx);
			emit("ready");
			return machine;
		}

		get state(): MachineState {
			return this.#ctx.state;
		}

		get info(): MachineInfo {
			const ctx = this.#ctx;
			let transport = "inline";
			try {
				transport = ctx.kernel.transport;
			} catch {
				// Keep the default when the handle is unavailable.
			}
			return {
				name: "nocket",
				version: runtime.version,
				engine: runtime.engineVersion,
				template: ctx.label,
				memoryMiB: ctx.memoryMiB,
				cpus: ctx.cpus,
				storage: ctx.storageName ?? "ephemeral",
				network: ctx.netMode,
				state: ctx.state,
				transport,
				mounts: Object.keys(ctx.kernelMounts).sort(),
				supports: {
					storage: runtime.supports.storage,
					hostEndpoints: runtime.supports.hostEndpoints,
				},
			};
		}

		get fs() {
			return createFsApi(this.#ctx.mounts);
		}

		/** Serialize lifecycle operations (stop, reset, restore, snapshot, expose). */
		async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
			const previous = this.#queue;
			let release!: () => void;
			this.#queue = new Promise<void>((resolve) => {
				release = resolve;
			});
			await previous;
			try {
				return await operation();
			} finally {
				release();
			}
		}

		#watch(kernel: KernelHandle): void {
			const settle = (): void => {
				if (this.#ctx.kernel === kernel && this.#ctx.state === "running") {
					this.#ctx.state = "stopped";
					void this.#closeEndpoints();
					void this.#releaseStorageLease();
				}
			};
			kernel.exited.then(settle, settle);
		}

		#requireRunning(action: string): KernelHandle {
			if (this.#ctx.state !== "running") {
				throw optionError(
					`cannot ${action}: the machine is stopped`,
					"Call restore(), reset() or Machine.boot().",
				);
			}
			return this.#ctx.kernel;
		}

		async #closeEndpoints(): Promise<void> {
			const endpoints = [...this.#ctx.endpoints];
			this.#ctx.endpoints.clear();
			await Promise.all(
				endpoints.map(async (endpoint) => {
					try {
						await endpoint.close();
					} catch {
						// Closing is best-effort.
					}
				}),
			);
		}

		#releaseStorageLease(): Promise<void> {
			const lease = this.#ctx.storageLease;
			if (lease === undefined) {
				return this.#leaseReleased;
			}
			this.#ctx.storageLease = undefined;
			this.#leaseReleased = lease.release().catch(() => undefined);
			return this.#leaseReleased;
		}

		async #halt(): Promise<void> {
			const ctx = this.#ctx;
			if (ctx.state !== "running") {
				await this.#closeEndpoints();
				await this.#releaseStorageLease();
				return;
			}
			const kernel = ctx.kernel;
			ctx.state = "stopped";
			await this.#closeEndpoints();
			await kernel.stop().catch(() => undefined);
			await kernel.exited.catch(() => undefined);
			await this.#releaseStorageLease();
		}

		#adoptKernel(kernel: KernelHandle): void {
			const ctx = this.#ctx;
			const facts = kernelFacts(kernel, ctx.cpus);
			ctx.kernel = kernel;
			ctx.memoryMiB = facts.memoryMiB;
			ctx.cpus = facts.cpus;
			ctx.state = "running";
			this.#watch(kernel);
		}

		async exec(command: string, options?: ExecOptions): Promise<ExecResult>;
		async exec(file: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult>;
		async exec(
			first: string,
			second?: readonly string[] | ExecOptions,
			third?: ExecOptions,
		): Promise<ExecResult> {
			const kernel = this.#requireRunning("run a command");
			const call = normalizeCommand(first, second, third, "exec");
			const options = (call.options ?? {}) as Record<string, unknown>;
			const run = validateRunOptions(options, EXEC_KEYS, "exec");
			let input: string | Uint8Array | undefined;
			if (options.input !== undefined) {
				if (typeof options.input !== "string" && !(options.input instanceof Uint8Array)) {
					throw optionError("exec: input must be a string or Uint8Array");
				}
				input = options.input;
			}
			let timeout: number | undefined;
			if (options.timeout !== undefined) {
				if (
					typeof options.timeout !== "number" ||
					!Number.isFinite(options.timeout) ||
					options.timeout <= 0
				) {
					throw optionError("exec: timeout must be a positive number of milliseconds");
				}
				timeout = options.timeout;
			}
			let maxOutputBytes: number | undefined;
			if (options.maxOutputBytes !== undefined) {
				if (
					typeof options.maxOutputBytes !== "number" ||
					!Number.isSafeInteger(options.maxOutputBytes) ||
					options.maxOutputBytes < 1
				) {
					throw optionError(
						"exec: maxOutputBytes must be a positive integer",
						"Example: maxOutputBytes: 1048576 (1 MiB per stream).",
					);
				}
				maxOutputBytes = options.maxOutputBytes;
			}
			let external: AbortSignal | undefined;
			if (options.signal !== undefined) {
				if (!isAbortSignalLike(options.signal)) {
					throw optionError("exec: signal must be an AbortSignal");
				}
				external = options.signal;
			}
			if (isAborted(external)) {
				// Never start a program that is already aborted.
				throw new MachineError("E_ABORTED", "operation aborted");
			}
			const scope = createAbortScope(timeout, external);
			try {
				const result = await execText(kernel, call.file, call.args, {
					cwd: run.cwd,
					...(run.env !== undefined ? { env: run.env } : {}),
					...(run.user !== undefined ? { user: run.user } : {}),
					...(input !== undefined ? { input } : {}),
					...(maxOutputBytes !== undefined ? { maxBuffer: maxOutputBytes } : {}),
					...(scope.signal !== undefined ? { signal: scope.signal } : {}),
				});
				return result;
			} catch (error) {
				throw toMachineError(error, {
					action: "exec",
					file: call.file,
					timedOut: scope.timedOut(),
					aborted: isAborted(external),
					...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
				});
			} finally {
				scope.cleanup();
			}
		}

		async syncMounts(): Promise<void> {
			const kernel = this.#requireRunning("sync host mounts");
			let result: TextExecResult;
			try {
				result = await execText(kernel, "sh", ["-c", SYNC_MOUNTS_COMMAND], { cwd: "/" });
			} catch (error) {
				throw toMachineError(error, { action: "exec", file: "sh" });
			}
			if (result.exitCode !== 0) {
				const detail = (result.stderr.trim() || result.stdout.trim()).slice(0, 300);
				throw new MachineError(
					"E_UNSUPPORTED",
					`cannot sync host mounts in the guest (exit ${result.exitCode ?? "signal"})${detail.length > 0 ? `: ${detail}` : ""}`,
					{
						hint: "syncMounts() needs a guest that can drop file caches: writable /proc/sys/vm/drop_caches as root, or passwordless sudo.",
					},
				);
			}
		}

		async spawn(command: string, options?: SpawnOptions): Promise<Process>;
		async spawn(file: string, args: readonly string[], options?: SpawnOptions): Promise<Process>;
		async spawn(
			first: string,
			second?: readonly string[] | SpawnOptions,
			third?: SpawnOptions,
		): Promise<Process> {
			const kernel = this.#requireRunning("spawn a program");
			const call = normalizeCommand(first, second, third, "spawn");
			const run = validateRunOptions(call.options, RUN_KEYS, "spawn");
			let child: Subprocess;
			try {
				child = await kernel.spawn(call.file, call.args, {
					pty: false,
					cwd: run.cwd,
					...(run.env !== undefined ? { env: run.env } : {}),
					...(run.user !== undefined ? { user: run.user } : {}),
				});
			} catch (error) {
				throw toMachineError(error, { action: "spawn", file: call.file });
			}
			return {
				pid: child.pid,
				stdin: child.stdin,
				stdout: child.stdout,
				stderr: child.stderr,
				exited: child.ended.then(mapExit, (error: unknown) => {
					throw toMachineError(error, { action: "spawn", file: call.file });
				}),
				kill(signal?: string) {
					try {
						child.kill(signal);
					} catch (error) {
						throw toMachineError(error, { action: "spawn", file: call.file });
					}
				},
				close: () =>
					child.close().catch((error: unknown) => {
						throw toMachineError(error, { action: "spawn", file: call.file });
					}),
			};
		}

		async shell(options?: ShellOptions): Promise<Terminal> {
			const kernel = this.#requireRunning("open a shell");
			const raw = options ?? {};
			if (!isRecord(raw)) {
				throw optionError("shell: options must be an object");
			}
			rejectUnknownKeys(raw, SHELL_KEYS, "shell");
			const run = validateRunOptions(raw, SHELL_KEYS, "shell");
			const cols = raw.cols ?? 80;
			const rows = raw.rows ?? 24;
			if (typeof cols !== "number" || !Number.isInteger(cols) || cols < 1) {
				throw optionError("shell: cols must be a positive integer");
			}
			if (typeof rows !== "number" || !Number.isInteger(rows) || rows < 1) {
				throw optionError("shell: rows must be a positive integer");
			}
			let term: string | undefined;
			if (raw.term !== undefined) {
				if (
					typeof raw.term !== "string" ||
					raw.term.length === 0 ||
					raw.term.length > 64 ||
					!/^[\x20-\x7e]+$/.test(raw.term)
				) {
					throw optionError("shell: term must be 1–64 printable ASCII characters");
				}
				term = raw.term;
			}
			let session: Pty;
			try {
				session = await kernel.spawn(undefined, undefined, {
					pty: true,
					cols,
					rows,
					cwd: run.cwd,
					...(run.env !== undefined ? { env: run.env } : {}),
					...(run.user !== undefined ? { user: run.user } : {}),
					...(term !== undefined ? { term } : {}),
				});
			} catch (error) {
				throw toMachineError(error, { action: "shell" });
			}
			const guard = (operation: () => void): void => {
				try {
					operation();
				} catch (error) {
					throw toMachineError(error, { action: "shell" });
				}
			};
			return {
				pid: session.pid,
				output: session.output,
				write: (data) =>
					Promise.resolve()
						.then(() => session.write(data))
						.catch((error: unknown) => {
							throw toMachineError(error, { action: "shell" });
						}),
				resize: (c, r) => guard(() => session.resize(c, r)),
				kill: (signal?: string) => guard(() => session.kill(signal)),
				exited: session.ended.then(mapExit, (error: unknown) => {
					throw toMachineError(error, { action: "shell" });
				}),
			};
		}

		async snapshot(): Promise<Snapshot> {
			return this.#exclusive(() => this.#snapshotImpl());
		}

		async #snapshotImpl(): Promise<Snapshot> {
			const kernel = this.#requireRunning("take a snapshot");
			let raw: KernelSnapshot;
			try {
				raw = await kernel.snapshot({ stop: true } satisfies SnapshotOptions);
			} catch (error) {
				const message = messageOf(error);
				const inMemoryDisk = /keeps its writes in memory|does not save them/i.test(message);
				throw new MachineError("E_SNAPSHOT", `cannot take snapshot: ${message}`, {
					hint: inMemoryDisk
						? "Snapshots need disks that keep their writes; remove in-memory disks (for example { kind: 'file', snapshot: true }) before snapshotting."
						: "The machine keeps running after a failed snapshot.",
					cause: error,
				});
			}
			let bytes: Uint8Array;
			try {
				bytes = encodeSnapshot(raw);
			} catch (error) {
				throw new MachineError("E_SNAPSHOT", `cannot encode snapshot: ${messageOf(error)}`, {
					cause: error,
				});
			}
			if (this.#ctx.kernel === kernel) {
				this.#ctx.state = "stopped";
				await this.#closeEndpoints();
				await this.#releaseStorageLease();
			}
			return {
				bytes,
				fingerprint: raw.fingerprint,
				memoryMiB: Math.round(raw.memory.byteLength / (1024 * 1024)),
				cpus: raw.cpus ?? 1,
			};
		}

		async restore(input: Snapshot | Uint8Array): Promise<void> {
			return this.#exclusive(() => this.#restoreImpl(input));
		}

		async #restoreImpl(input: Snapshot | Uint8Array): Promise<void> {
			const bytes =
				input instanceof Uint8Array
					? input
					: isRecord(input) && input.bytes instanceof Uint8Array
						? input.bytes
						: undefined;
			if (bytes === undefined) {
				throw optionError(
					"restore() expects a Snapshot or its encoded bytes (Uint8Array)",
					"Pass the value returned by machine.snapshot(), or snapshot.bytes.",
				);
			}
			let raw: KernelSnapshot;
			try {
				raw = decodeSnapshot(bytes);
			} catch (error) {
				throw new MachineError("E_SNAPSHOT", `invalid snapshot data: ${messageOf(error)}`, {
					hint: "Pass the bytes from machine.snapshot().bytes.",
					cause: error,
				});
			}
			await this.#halt();
			const ctx = this.#ctx;
			let lease: RuntimeStorageLease | undefined;
			let disks = ctx.disks;
			if (
				ctx.storageName !== undefined &&
				ctx.storageBase !== undefined &&
				ctx.storageTemplate !== undefined
			) {
				const storage = ctx.runtime.storage;
				if (storage === undefined) {
					throw unsupportedStorage(ctx.runtime);
				}
				try {
					lease = await storage.open(
						ctx.storageName,
						{
							base: ctx.storageBase,
							template: ctx.storageTemplate,
						},
						storageOpenContext(ctx.runtime, ctx.boot),
					);
				} catch (error) {
					throw toMachineError(error, { action: "storage" });
				}
				disks = lease.disks;
			}
			let kernel: KernelHandle;
			try {
				const options: CreateKernelOptions = {
					restore: raw,
					mounts: ctx.kernelMounts,
				};
				const net = ctx.makeNet();
				if (net !== undefined) {
					options.net = net;
				}
				if (ctx.distro !== undefined) {
					options.distro = ctx.distro;
				}
				if (disks.length > 0) {
					options.disks = disks;
				}
				kernel = await ctx.runtime.createKernel(options);
			} catch (error) {
				await lease?.release().catch(() => undefined);
				throw toMachineError(error, { action: "restore" });
			}
			ctx.disks = disks;
			ctx.storageLease = lease;
			this.#adoptKernel(kernel);
		}

		async reset(): Promise<void> {
			return this.#exclusive(() => this.#resetImpl());
		}

		async #resetImpl(): Promise<void> {
			await this.#halt();
			const ctx = this.#ctx;
			const emit = createEmit(ctx.boot.onProgress);
			const state = await prepareRuntimeState(runtime, ctx.boot, ctx.kernelMounts, emit, undefined);
			ctx.kernel = state.kernel;
			ctx.distro = state.distro;
			ctx.disks = state.disks;
			ctx.storageName = state.storageName;
			ctx.storageBase = state.storageBase;
			ctx.storageTemplate = state.storageTemplate;
			ctx.storageLease = state.storageLease;
			ctx.label = state.label;
			ctx.netMode = state.netMode;
			ctx.makeNet = state.makeNet;
			ctx.memoryMiB = state.memoryMiB;
			ctx.cpus = state.cpus;
			ctx.state = "running";
			this.#watch(state.kernel);
			emit("ready");
		}

		async expose(port: number): Promise<Endpoint> {
			if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
				throw optionError(
					"expose: port must be an integer between 1 and 65535",
					"Example: expose(3000).",
				);
			}
			return this.#exclusive(() => this.#exposeImpl(port));
		}

		async #exposeImpl(port: number): Promise<Endpoint> {
			const kernel = this.#requireRunning("expose a port");
			const ctx = this.#ctx;
			let endpoint: Endpoint;
			if (ctx.runtime.createEndpoint !== undefined && ctx.runtime.supports.hostEndpoints) {
				const target: RuntimeEndpointTarget = {
					port,
					connect: () => kernel.connect(port),
				};
				try {
					endpoint = await ctx.runtime.createEndpoint(target);
				} catch (error) {
					throw toMachineError(error, { action: "expose" });
				}
				if (ctx.state !== "running" || ctx.kernel !== kernel) {
					await endpoint.close().catch(() => undefined);
					throw optionError(
						"cannot expose a port: the machine is stopped",
						"Call restore(), reset() or Machine.boot().",
					);
				}
			} else {
				endpoint = fallbackEndpoint(kernel, port);
			}
			let closed = false;
			const tracked: Endpoint = {
				port: endpoint.port,
				...(endpoint.url !== undefined ? { url: endpoint.url } : {}),
				fetch: async (path, init) => {
					if (closed) {
						throw optionError("endpoint is closed");
					}
					try {
						return await endpoint.fetch(path, init);
					} catch (error) {
						if (error instanceof MachineError) {
							throw error;
						}
						throw new MachineError(
							"E_NETWORK",
							`request to guest port ${port} failed: ${messageOf(error)}`,
							{ hint: "Is the server listening inside the guest?", cause: error },
						);
					}
				},
				close: async () => {
					if (closed) {
						return;
					}
					closed = true;
					ctx.endpoints.delete(tracked);
					await endpoint.close();
				},
			};
			ctx.endpoints.add(tracked);
			return tracked;
		}

		async #doStop(): Promise<void> {
			const ctx = this.#ctx;
			const kernel = ctx.kernel;
			ctx.state = "stopped";
			await this.#closeEndpoints();
			const exited = kernel.exited.then(
				() => true,
				() => true,
			);
			void kernel.exec("sh", ["-lc", POWEROFF_COMMAND]).catch(() => undefined);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timedOut = new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), STOP_GRACE_MS);
			});
			const finished = await Promise.race([exited, timedOut]);
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			if (!finished) {
				await kernel.stop().catch(() => undefined);
				await exited;
			}
			await this.#releaseStorageLease();
		}

		async stop(): Promise<void> {
			return this.#exclusive(async () => {
				if (this.#ctx.state !== "running") {
					// A natural exit releases the lease asynchronously; stop() waits for it.
					await this.#releaseStorageLease();
					return;
				}
				await this.#doStop();
			});
		}
	};
}

/** Create a `Machine` class bound to a platform `Runtime`. */
export function createNocket(runtime: Runtime): { Machine: MachineConstructor } {
	return { Machine: createMachineClass(runtime) };
}
