/**
 * vmly — the Node SDK: a portable Linux machine in WebAssembly.
 *
 * ```ts
 * import { Machine } from "vmly";
 * const vm = await Machine.boot();
 * const { stdout } = await vm.exec("uname -a");
 * await vm.stop();
 * ```
 */

import type { Machine as MachineInstance } from "@vmly/core";
import { createVmly } from "@vmly/core";
import { createNodeRuntime } from "./runtime.ts";

const vmly = createVmly(createNodeRuntime());

/** Boot, control and stop a Linux machine (`await Machine.boot()`). */
export const Machine = vmly.Machine;
export type Machine = MachineInstance;
export type {
	BootOptions,
	Endpoint,
	ExecOptions,
	ExecResult,
	ExitStatus,
	FsApi,
	FsEntry,
	FsEntryType,
	MachineErrorCode,
	MachineErrorOptions,
	MachineInfo,
	MachineState,
	Process,
	ProgressEvent,
	ProgressStage,
	RunOptions,
	ShellOptions,
	Snapshot,
	SpawnOptions,
	Terminal,
} from "@vmly/core";
export { BUILTIN_TEMPLATES, isMachineError, MachineError } from "@vmly/core";
export { MemoryFs } from "unkernel";
