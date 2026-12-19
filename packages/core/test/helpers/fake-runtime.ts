/**
 * Test doubles for the core Runtime contract. No wasm, no real kernel: tests
 * observe exactly what the Machine hands to the runtime and simulate replies.
 */

import {
	type CreateKernelOptions,
	type DiskSpec,
	type DistroSource,
	encodeSnapshot,
	type KernelSnapshot,
	type NetBackend,
	type SupportReport,
} from "unkernel";
import { MachineError } from "../../src/errors.ts";
import type {
	Endpoint,
	Runtime,
	RuntimeDownloadProgress,
	RuntimeEndpointTarget,
	RuntimeStorage,
	RuntimeStorageLease,
	RuntimeStorageOpenContext,
	RuntimeSupports,
	StorageCreate,
	StorageMetadata,
} from "../../src/index.ts";
import { STOP_GRACE_MS } from "../../src/machine.ts";
import type { OfficialTemplateName, TemplateBase } from "../../src/templates.ts";

export interface FakeExecCall {
	file: string;
	args: readonly string[];
	options: Record<string, unknown> | undefined;
}

export interface FakeExecResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal: number | null;
}

export function ok(stdout = "", stderr = ""): FakeExecResult {
	return { stdout, stderr, exitCode: 0, signal: null };
}

export type FakeExecHandler = (
	call: FakeExecCall,
	kernel: FakeKernel,
) => FakeExecResult | Promise<FakeExecResult>;

export function makeFakeSnapshot(overrides: Partial<KernelSnapshot> = {}): KernelSnapshot {
	return {
		version: 1,
		fingerprint: "fake-fp",
		cpus: 1,
		memory64: false,
		memory: new Uint8Array(2 * 1024 * 1024),
		monotonicMs: 0,
		consoleSize: 0,
		input: new Uint8Array(0),
		disks: [],
		devices: {},
		...overrides,
	};
}

export function encodedFakeSnapshot(overrides: Partial<KernelSnapshot> = {}): Uint8Array {
	return encodeSnapshot(makeFakeSnapshot(overrides));
}

export interface FakeSubprocess {
	pid: number;
	version: number;
	features: number;
	exitCode: number | null;
	stdin: WritableStream<Uint8Array | string>;
	stdout: ReadableStream<Uint8Array>;
	stderr: ReadableStream<Uint8Array>;
	ended: Promise<unknown>;
	kill(signal?: string): void;
	close(): Promise<void>;
	/** Test controls */
	pushStdout(text: string): void;
	pushStderr(text: string): void;
	finish(stdoutText?: string, stderrText?: string, code?: number): void;
	signalled(code: number): void;
	readonly stdinChunks: (Uint8Array | string)[];
	readonly kills: (string | undefined)[];
	readonly closed: boolean;
}

export function createFakeSubprocess(): FakeSubprocess {
	let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
	let stderrController!: ReadableStreamDefaultController<Uint8Array>;
	let resolveEnded!: (value: unknown) => void;
	const ended = new Promise<unknown>((resolve) => {
		resolveEnded = resolve;
	});
	const encoder = new TextEncoder();
	const stdinChunks: (Uint8Array | string)[] = [];
	const kills: (string | undefined)[] = [];
	let closed = false;
	const stdout = new ReadableStream<Uint8Array>({
		start(controller) {
			stdoutController = controller;
		},
	});
	const stderr = new ReadableStream<Uint8Array>({
		start(controller) {
			stderrController = controller;
		},
	});
	const stdin = new WritableStream<Uint8Array | string>({
		write(chunk) {
			stdinChunks.push(chunk);
		},
	});
	const finishWith = (value: unknown): void => {
		try {
			stdoutController.close();
		} catch {
			// already closed
		}
		try {
			stderrController.close();
		} catch {
			// already closed
		}
		resolveEnded(value);
	};
	return {
		pid: 4242,
		version: 1,
		features: 0,
		exitCode: null,
		stdin,
		stdout,
		stderr,
		ended,
		kill(signal?: string) {
			kills.push(signal);
		},
		async close() {
			closed = true;
			finishWith({ type: "closed" });
		},
		pushStdout(text: string) {
			stdoutController.enqueue(encoder.encode(text));
		},
		pushStderr(text: string) {
			stderrController.enqueue(encoder.encode(text));
		},
		finish(stdoutText?: string, stderrText?: string, code = 0) {
			if (stdoutText !== undefined) {
				stdoutController.enqueue(encoder.encode(stdoutText));
			}
			if (stderrText !== undefined) {
				stderrController.enqueue(encoder.encode(stderrText));
			}
			finishWith({ type: "exit", code });
		},
		signalled(code: number) {
			finishWith({ type: "signal", signal: code, coreDumped: false });
		},
		stdinChunks,
		kills,
		get closed() {
			return closed;
		},
	};
}

export interface FakePty {
	pid: number;
	version: number;
	features: number;
	exitCode: number | null;
	sessionId: string | undefined;
	output: ReadableStream<Uint8Array>;
	write(data: Uint8Array | string): Promise<void>;
	resize(cols: number, rows: number, xpixel?: number, ypixel?: number): void;
	kill(signal?: string): void;
	ended: Promise<unknown>;
	/** Test controls */
	push(text: string): void;
	finish(code?: number): void;
	readonly writes: (Uint8Array | string)[];
	readonly resizes: [number, number][];
	readonly kills: (string | undefined)[];
}

export function createFakePty(): FakePty {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let resolveEnded!: (value: unknown) => void;
	const ended = new Promise<unknown>((resolve) => {
		resolveEnded = resolve;
	});
	const encoder = new TextEncoder();
	const writes: (Uint8Array | string)[] = [];
	const resizes: [number, number][] = [];
	const kills: (string | undefined)[] = [];
	const output = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		},
	});
	return {
		pid: 5151,
		version: 1,
		features: 0,
		exitCode: null,
		sessionId: undefined,
		output,
		async write(data) {
			writes.push(data);
		},
		resize(cols, rows) {
			resizes.push([cols, rows]);
		},
		kill(signal) {
			kills.push(signal);
		},
		ended,
		push(text) {
			controller.enqueue(encoder.encode(text));
		},
		finish(code = 0) {
			controller.close();
			resolveEnded({ type: "exit", code });
		},
		writes,
		resizes,
		kills,
	};
}

export interface RecordingBackend extends NetBackend {
	readonly connects: { host: string; port: number }[];
	readonly lookups: string[];
	readonly closedCount: number;
}

export function recordingBackend(): RecordingBackend {
	const connects: { host: string; port: number }[] = [];
	const lookups: string[] = [];
	let closed = 0;
	return {
		connects,
		lookups,
		get closedCount() {
			return closed;
		},
		connect(addr, events) {
			connects.push(addr);
			queueMicrotask(() => events.onConnect());
			return {
				write() {},
				end() {},
				destroy() {},
				pause() {},
				resume() {},
				get buffered() {
					return 0;
				},
			};
		},
		lookup(name) {
			lookups.push(name);
			return Promise.resolve(["203.0.113.5"]);
		},
		close() {
			closed++;
		},
	};
}

export const defaultExecHandler: FakeExecHandler = (call, kernel) => {
	const command = call.file === "sh" && call.args[0] === "-lc" ? (call.args[1] ?? "") : "";
	if (command.includes("poweroff")) {
		if (kernel.execOnPoweroff) {
			kernel.exit("halt");
		}
		return ok();
	}
	return ok();
};

export class FakeKernel {
	readonly options: CreateKernelOptions;
	execCalls: FakeExecCall[] = [];
	spawnCalls: {
		file: string | undefined;
		args: readonly string[] | undefined;
		options: Record<string, unknown> | undefined;
	}[] = [];
	snapshotCalls: { stop?: boolean }[] = [];
	stopCalls = 0;
	connectCalls: number[] = [];
	fetchCalls: { input: string; init?: RequestInit }[] = [];
	execHandler: FakeExecHandler = defaultExecHandler;
	spawnHandler:
		| ((call: {
				file?: string;
				args?: readonly string[];
				options?: Record<string, unknown>;
		  }) => unknown)
		| undefined;
	snapshotHandler: ((options: { stop?: boolean }) => Promise<KernelSnapshot>) | undefined;
	stopHandler: (() => Promise<void> | void) | undefined;
	execOnPoweroff = true;
	memoryMiB: number;
	memory64 = false;
	transport: "inline" | "messages" | "shared" = "inline";
	statsCpus: number;
	exited: Promise<{ code: number; reason: string; kind: string }>;
	#resolveExited!: (value: { code: number; reason: string; kind: string }) => void;
	#exitedSettled = false;

	constructor(options: CreateKernelOptions) {
		this.options = options;
		this.memoryMiB = options.memoryMiB ?? 512;
		this.statsCpus = options.cpus ?? 1;
		this.exited = new Promise((resolve) => {
			this.#resolveExited = resolve;
		});
	}

	exit(kind = "halt"): void {
		if (this.#exitedSettled) {
			return;
		}
		this.#exitedSettled = true;
		this.#resolveExited({ code: 0, reason: "", kind });
	}

	get exitedSettled(): boolean {
		return this.#exitedSettled;
	}

	stats(): { cpus: number; transport: string } {
		return { cpus: this.statsCpus, transport: this.transport };
	}

	async stop(): Promise<{ code: number; reason: string; kind: string }> {
		this.stopCalls++;
		if (this.stopHandler !== undefined) {
			await this.stopHandler();
		}
		const result = { code: 0, reason: "stopped", kind: "stopped" };
		this.exit("stopped");
		return result;
	}

	async snapshot(options: { stop?: boolean } = {}): Promise<KernelSnapshot> {
		this.snapshotCalls.push(options);
		const raw = this.snapshotHandler ? await this.snapshotHandler(options) : makeFakeSnapshot();
		if (options.stop === true) {
			this.exit("stopped");
		}
		return raw;
	}

	async exec(
		file: string,
		args: readonly string[] = [],
		options?: Record<string, unknown>,
	): Promise<FakeExecResult> {
		const call: FakeExecCall = { file, args, options };
		this.execCalls.push(call);
		return this.execHandler(call, this);
	}

	async spawn(
		file?: string,
		args?: readonly string[],
		options?: Record<string, unknown>,
	): Promise<unknown> {
		const call = { file, args, options };
		this.spawnCalls.push(call);
		if (this.spawnHandler !== undefined) {
			return this.spawnHandler(call);
		}
		return options?.pty === true ? createFakePty() : createFakeSubprocess();
	}

	async connect(port: number): Promise<{ port: number }> {
		this.connectCalls.push(port);
		return { port };
	}

	fetchHandler: ((url: string, init?: RequestInit) => Response | Promise<Response>) | undefined;

	async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		this.fetchCalls.push({ input: url, ...(init !== undefined ? { init } : {}) });
		if (this.fetchHandler !== undefined) {
			return this.fetchHandler(url, init);
		}
		return new Response(`ok:${url}`, { status: 200 });
	}
}

export interface FakeStorageRecord {
	name: string;
	base: TemplateBase;
	template: OfficialTemplateName | "custom";
}

export interface FakeLeaseRecord {
	name: string;
	base: TemplateBase;
	template: OfficialTemplateName | "custom";
	releaseCalls: number;
	released: boolean;
}

export interface FakeStorageCall {
	op: "inspect" | "open";
	name: string;
	create?: StorageCreate;
	context?: RuntimeStorageOpenContext;
}

export interface FakeRuntimeOptions {
	supports?: Partial<RuntimeSupports>;
	noDefaultNet?: boolean;
	distro?: DistroSource | undefined | ((signal?: AbortSignal) => Promise<DistroSource | undefined>);
	distroError?: Error;
	downloadEvents?: RuntimeDownloadProgress[];
	supportReport?: Partial<SupportReport>;
	checkSupportImpl?: () => Promise<SupportReport>;
	cacheDir?: string;
	version?: string;
	engineVersion?: string;
	name?: string;
	kernelFactory?: (options: CreateKernelOptions, index: number) => FakeKernel;
	storageRecords?: Record<string, FakeStorageRecord>;
	storageInspectError?: Error;
	storageOpenError?: Error;
	/** When set, storage lease release waits for this promise (to test async cleanup). */
	leaseReleaseGate?: Promise<void>;
	endpointFactory?: (target: RuntimeEndpointTarget) => Promise<Endpoint>;
	endpointError?: Error;
}

export class FakeRuntime implements Runtime {
	readonly name: string;
	readonly version: string;
	readonly engineVersion: string;
	supports: RuntimeSupports;
	readonly kernels: FakeKernel[] = [];
	readonly createKernelOptions: CreateKernelOptions[] = [];
	readonly defaultBackends: RecordingBackend[] = [];
	readonly storageRecords = new Map<string, FakeStorageRecord>();
	readonly storageCalls: FakeStorageCall[] = [];
	readonly leases: FakeLeaseRecord[] = [];
	activeLeaseNames = new Set<string>();
	/** Names locked by "another process"; open() rejects with E_STORAGE. */
	readonly lockedByOther = new Set<string>();
	storageInspectError: Error | undefined;
	storageOpenError: Error | undefined;
	readonly leaseReleaseGate: Promise<void> | undefined;
	readonly endpointTargets: RuntimeEndpointTarget[] = [];
	endpointClosed = 0;
	resolveDistroCalls = 0;
	checkSupportCalls = 0;
	downloadEvents: RuntimeDownloadProgress[] | undefined;
	distro: DistroSource | undefined | ((signal?: AbortSignal) => Promise<DistroSource | undefined>);
	distroError: Error | undefined;
	supportReport: SupportReport;
	checkSupportImpl: (() => Promise<SupportReport>) | undefined;
	cacheDirValue: string | undefined;
	kernelFactory: ((options: CreateKernelOptions, index: number) => FakeKernel) | undefined;
	endpointFactory: ((target: RuntimeEndpointTarget) => Promise<Endpoint>) | undefined;
	endpointError: Error | undefined;
	noDefaultNet: boolean;
	readonly storage: RuntimeStorage;

	constructor(options: FakeRuntimeOptions = {}) {
		this.name = options.name ?? "node";
		this.version = options.version ?? "0.2.0";
		this.engineVersion = options.engineVersion ?? "0.3.0-fake";
		this.supports = {
			storage: true,
			hostEndpoints: true,
			...options.supports,
		};
		this.supportReport = {
			ok: true,
			wasm: true,
			bigint: true,
			jspi: true,
			memory64: false,
			problems: [],
			...options.supportReport,
		};
		this.checkSupportImpl = options.checkSupportImpl;
		this.distro = "distro" in options ? options.distro : "/fake/alpine.erofs";
		this.distroError = options.distroError;
		this.downloadEvents = options.downloadEvents;
		this.cacheDirValue = options.cacheDir;
		this.storageInspectError = options.storageInspectError;
		this.storageOpenError = options.storageOpenError;
		this.leaseReleaseGate = options.leaseReleaseGate;
		this.kernelFactory = options.kernelFactory;
		this.endpointFactory = options.endpointFactory;
		this.endpointError = options.endpointError;
		this.noDefaultNet = options.noDefaultNet ?? false;
		if (this.noDefaultNet) {
			Object.defineProperty(this, "defaultNet", { value: undefined, configurable: true });
		}
		for (const record of Object.values(options.storageRecords ?? {})) {
			this.storageRecords.set(record.name, { ...record });
		}
		const runtime = this;
		const metaFor = (record: FakeStorageRecord): StorageMetadata => ({
			name: record.name,
			base: record.base,
			template: record.template,
		});
		this.storage = {
			async inspect(name: string): Promise<StorageMetadata | undefined> {
				runtime.storageCalls.push({ op: "inspect", name });
				if (runtime.storageInspectError !== undefined) {
					throw runtime.storageInspectError;
				}
				const record = runtime.storageRecords.get(name);
				return record === undefined ? undefined : metaFor(record);
			},
			async open(
				name: string,
				create: StorageCreate,
				context?: RuntimeStorageOpenContext,
			): Promise<RuntimeStorageLease> {
				runtime.storageCalls.push({
					op: "open",
					name,
					create: { ...create },
					...(context !== undefined ? { context: { ...context } } : {}),
				});
				if (runtime.storageOpenError !== undefined) {
					throw runtime.storageOpenError;
				}
				if (runtime.lockedByOther.has(name) || runtime.activeLeaseNames.has(name)) {
					throw new MachineError("E_STORAGE", `storage "${name}" is in use`, {
						hint: "Wait for the other nocket process to finish, or use another storage name.",
					});
				}
				let record = runtime.storageRecords.get(name);
				if (record !== undefined) {
					if (record.base !== create.base) {
						throw new MachineError(
							"E_STORAGE",
							`storage "${name}" belongs to ${record.template}, not ${create.template}`,
							{ hint: `Boot with ${record.template}, or use another storage name.` },
						);
					}
				} else {
					record = { name, base: create.base, template: create.template };
					runtime.storageRecords.set(name, record);
				}
				const leaseRecord: FakeLeaseRecord = {
					name,
					base: record.base,
					template: record.template,
					releaseCalls: 0,
					released: false,
				};
				runtime.leases.push(leaseRecord);
				runtime.activeLeaseNames.add(name);
				const disks: DiskSpec[] = [{ kind: "file", path: `/fake/storage/${name}.img` }];
				return {
					disks,
					info: metaFor(record),
					release: async () => {
						if (runtime.leaseReleaseGate !== undefined) {
							await runtime.leaseReleaseGate;
						}
						leaseRecord.releaseCalls++;
						if (!leaseRecord.released) {
							leaseRecord.released = true;
							runtime.activeLeaseNames.delete(name);
						}
					},
				};
			},
		};
	}

	cacheDir(): string | undefined {
		return this.cacheDirValue;
	}

	async checkSupport(): Promise<SupportReport> {
		this.checkSupportCalls++;
		if (this.checkSupportImpl !== undefined) {
			return this.checkSupportImpl();
		}
		return this.supportReport;
	}

	async createKernel(options: CreateKernelOptions): Promise<never> {
		this.createKernelOptions.push(options);
		const index = this.createKernelOptions.length - 1;
		const kernel = this.kernelFactory
			? this.kernelFactory(options, index)
			: new FakeKernel(options);
		this.kernels.push(kernel);
		return kernel as never;
	}

	defaultNet(): NetBackend | undefined {
		if (this.noDefaultNet) {
			return undefined;
		}
		const backend = recordingBackend();
		this.defaultBackends.push(backend);
		return backend;
	}

	async resolveDistro(
		_name: "alpine",
		onProgress?: (progress: RuntimeDownloadProgress) => void,
		signal?: AbortSignal,
	): Promise<DistroSource | undefined> {
		this.resolveDistroCalls++;
		if (this.distroError !== undefined) {
			throw this.distroError;
		}
		if (typeof this.distro === "function") {
			return this.distro(signal);
		}
		for (const event of this.downloadEvents ?? []) {
			onProgress?.(event);
		}
		return this.distro;
	}

	createEndpoint(target: RuntimeEndpointTarget): Promise<Endpoint> {
		if (this.endpointError !== undefined) {
			return Promise.reject(this.endpointError);
		}
		this.endpointTargets.push(target);
		if (this.endpointFactory !== undefined) {
			return this.endpointFactory(target);
		}
		return Promise.resolve({
			port: target.port,
			url: `http://127.0.0.1:${40000 + target.port}`,
			async fetch(path = "/") {
				return new Response(`endpoint:${target.port}:${path}`);
			},
			async close() {},
		});
	}
}

export { STOP_GRACE_MS };
