/**
 * Public types of the nocket API. Kept in one file so every platform package
 * re-exports the exact same contract.
 */

import type { FsSource, NetBackend } from "unkernel";
import type { FsApi } from "./fs.ts";
import type { NetworkPolicy } from "./policy.ts";
import type { StorageOption, TemplateRef } from "./templates.ts";

export type { FsApi, FsEntry, FsEntryType } from "./fs.ts";
export type { NetworkPolicy, NetworkPolicyRule } from "./policy.ts";
export type {
	OfficialTemplate,
	OfficialTemplateName,
	StorageOption,
	TemplateAlias,
	TemplateBase,
	TemplatePathRef,
	TemplateRef,
	TemplateUrlRef,
} from "./templates.ts";

/** Platform capabilities reported by the runtime and exposed in `Machine.info`. */
export interface RuntimeSupports {
	/** Persistent data disks (`storage: "persist"` or `storage: { name }`). */
	readonly storage: boolean;
	/** Real loopback TCP endpoints for `expose()` (otherwise `fetch()` over vsock only). */
	readonly hostEndpoints: boolean;
}

export type ProgressStage = "support" | "template" | "download" | "boot" | "ready";

export interface ProgressEvent {
	stage: ProgressStage;
	/** Human-readable detail (template name, download progress, …). */
	detail?: string;
}

export interface BootOptions {
	/**
	 * Official template ("@nocket/base", "@nocket/alpine" or the aliases "base", "alpine")
	 * or a distro image reference ({ url, sha256? } / { path }). Defaults to
	 * "@nocket/base" unless a named storage is resumed.
	 */
	template?: TemplateRef;
	/** Guest memory in MiB (integer, 64–65536). Default 512. */
	memoryMiB?: number;
	/** Guest CPUs (integer, 1–16). Default 1. */
	cpus?: number;
	/** "ephemeral" (default), "persist" (named after the template) or { name }. */
	storage?: StorageOption;
	/** "auto" (platform default: host sockets on Node, off on web), "off", or a NetBackend. */
	net?: "auto" | "off" | NetBackend;
	/** Allow/deny rule or an unkernel NetPolicy function applied to the network backend. */
	policy?: NetworkPolicy;
	/** Host filesystems mounted in the guest. `/work` is always mounted (empty MemoryFs by default). */
	mounts?: Record<string, FsSource>;
	/** Progress listener for boot, template preparation and distro download steps. */
	onProgress?: (event: ProgressEvent) => void;
	/** Cancels boot and distro downloads. */
	signal?: AbortSignal;
}

export interface RunOptions {
	/** Working directory in the guest. Default "/work". */
	cwd?: string;
	/** Extra environment variables. */
	env?: Record<string, string>;
	/** Guest user name or uid. Default: the guest's default user (`user` on distros, root on the base shell). */
	user?: string | number;
}

export interface ExecOptions extends RunOptions {
	/** Bytes or text passed on stdin, then EOF. */
	input?: string | Uint8Array;
	/**
	 * The most bytes stdout and stderr may hold, each (a positive integer).
	 * When either stream exceeds it, the guest program is killed with SIGKILL
	 * and `exec()` rejects with `E_IO`. Default: 64 MiB per stream (the
	 * engine default). Use `spawn()` to stream and truncate output yourself.
	 */
	maxOutputBytes?: number;
	/** Kill the program after this many milliseconds with `E_TIMEOUT`. */
	timeout?: number;
	/** Abort the command (`E_ABORTED`). */
	signal?: AbortSignal;
}

export interface ExecResult {
	stdout: string;
	stderr: string;
	/** Exit status, or null when a signal ended the program. */
	exitCode: number | null;
	/** Signal number in the guest, or null when the program exited. */
	signal: number | null;
}

export type SpawnOptions = RunOptions;

export interface ExitStatus {
	exitCode: number | null;
	signal: number | null;
}

/** A running program on pipes (`machine.spawn`). */
export interface Process {
	readonly pid: number;
	/** stdin accepts text or bytes; close it to send EOF. */
	readonly stdin: WritableStream<Uint8Array | string>;
	/** Read (or cancel) stdout and stderr: `exited` settles once both end. */
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	/** How the program ended (or `{ exitCode: null, signal: null }` for lost/closed sessions). */
	readonly exited: Promise<ExitStatus>;
	/** Send a signal (`"SIGTERM"`/`"TERM"`, `"SIGKILL"`, …; default `SIGTERM`). */
	kill(signal?: string): void;
	/** Hang up the session (SIGHUP to the process group). */
	close(): Promise<void>;
}

export interface ShellOptions extends RunOptions {
	/** Terminal columns (default 80). */
	cols?: number;
	/** Terminal rows (default 24). */
	rows?: number;
	/** TERM value (default "xterm-256color"). */
	term?: string;
}

/** An interactive login shell on a pty (`machine.shell`). */
export interface Terminal {
	readonly pid: number;
	/** Pull stream of everything the terminal prints. Keep reading. */
	readonly output: ReadableStream<Uint8Array>;
	/** Type into the terminal. */
	write(data: string | Uint8Array): Promise<void>;
	/** Set the window size (the foreground process gets SIGWINCH). */
	resize(cols: number, rows: number): void;
	/** Send a signal to the shell (default SIGHUP). */
	kill(signal?: string): void;
	readonly exited: Promise<ExitStatus>;
}

/** An encoded machine snapshot (taken with `machine.snapshot()`, which stops the machine). */
export interface Snapshot {
	/** Encoded snapshot; pass it back to `restore()` or persist it. */
	readonly bytes: Uint8Array;
	/** Engine build fingerprint the snapshot belongs to. */
	readonly fingerprint: string;
	/** Guest memory size of the snapshot in MiB. */
	readonly memoryMiB: number;
	/** CPU count of the snapshot. */
	readonly cpus: number;
}

export interface EndpointFetchInit extends RequestInit {}

/** A guest TCP port exposed to the host (`machine.expose`). */
export interface Endpoint {
	/** The guest port. */
	readonly port: number;
	/** Loopback URL on the host (Node only; undefined when the host cannot listen). */
	readonly url?: string;
	/** HTTP request to the guest server: `path` is appended to the root (`"/"` by default). */
	fetch(path?: string, init?: EndpointFetchInit): Promise<Response>;
	/** Stop the endpoint (also done by stop(), reset() and restore()). */
	close(): Promise<void>;
}

export type MachineState = "running" | "stopped";

export interface MachineInfo {
	readonly name: "nocket";
	/** nocket package version. */
	readonly version: string;
	/** Pinned unkernel engine version. */
	readonly engine: string;
	/** Canonical template label ("@nocket/base", "@nocket/alpine" or "custom"). */
	readonly template: string;
	/** Actual guest memory in MiB. */
	readonly memoryMiB: number;
	/** Actual guest CPU count. */
	readonly cpus: number;
	/** "ephemeral" or the persistent storage name. */
	readonly storage: string;
	/** "on" (auto backend), "off" or "custom". */
	readonly network: "on" | "off" | "custom";
	readonly state: MachineState;
	/** Kernel transport: "inline", "messages" or "shared". */
	readonly transport: string;
	/** Guest mount paths configured for this machine, sorted (e.g. `["/work"]`). */
	readonly mounts: readonly string[];
	/** Capabilities the runtime platform supports (persistent storage, host endpoints). */
	readonly supports: RuntimeSupports;
}

/** A booted Linux machine. Create one with `Machine.boot()`. */
export interface Machine {
	/** Run a command (`sh -lc <command>`, cwd `/work`) or a program (`exec(file, args, options)`). Non-zero exits resolve. */
	exec(command: string, options?: ExecOptions): Promise<ExecResult>;
	exec(file: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult>;
	/** Start a program on pipes and stream its output (`spawn(command, options)` runs `sh -lc`). */
	spawn(command: string, options?: SpawnOptions): Promise<Process>;
	spawn(file: string, args: readonly string[], options?: SpawnOptions): Promise<Process>;
	/** Open an interactive login shell on a pty. */
	shell(options?: ShellOptions): Promise<Terminal>;
	/** Host-mounted files (`/work` and custom mounts). */
	readonly fs: FsApi;
	/** Save state and stop the machine at a consistent point. */
	snapshot(): Promise<Snapshot>;
	/** Resume from a snapshot (stops a running machine first). */
	restore(snapshot: Snapshot | Uint8Array): Promise<void>;
	/** Stop and boot again with the original options (persistent storage is kept). */
	reset(): Promise<void>;
	/** Expose a guest TCP port (on Node a real loopback URL; on web `fetch()` only). */
	expose(port: number): Promise<Endpoint>;
	/**
	 * Drop the guest's file caches so host writes to mounted folders (for example
	 * `/work`) are visible to new file opens/reads immediately instead of after
	 * the 9p attribute-cache window (~1 s). Runs as the guest's default user with
	 * a passwordless-sudo fallback; rejects with `E_UNSUPPORTED` if the guest
	 * cannot drop caches. Open files and running processes are not affected.
	 */
	syncMounts(): Promise<void>;
	/** Graceful poweroff, falling back to an immediate stop after 2 s. Idempotent. */
	stop(): Promise<void>;
	readonly info: MachineInfo;
	readonly state: MachineState;
}

export interface MachineConstructor {
	boot(options?: BootOptions): Promise<Machine>;
}
