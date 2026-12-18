/**
 * @vmly/web — vmly in the browser: a portable Linux machine in WebAssembly.
 *
 * ```js
 * import { Machine } from "@vmly/web";
 * const vm = await Machine.boot();
 * const { stdout } = await vm.exec("uname -a");
 * await vm.stop();
 * ```
 */

import type { Machine as MachineInstance } from "@vmly/core";
import { createVmly } from "@vmly/core";
import { createWebRuntime } from "./runtime.ts";

const vmly = createVmly(createWebRuntime());

/** Boot, control and stop a Linux machine (`await Machine.boot()`). */
export const Machine = vmly.Machine;
export type Machine = MachineInstance;
export type {
	BootOptions,
	BuiltinTemplate,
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
	NetworkPolicy,
	NetworkPolicyRule,
	Process,
	ProgressEvent,
	ProgressStage,
	Recipe,
	RecipeStep,
	RunOptions,
	ShellOptions,
	Snapshot,
	SpawnOptions,
	StorageOption,
	TemplatePathRef,
	TemplateRef,
	TemplateUrlRef,
	Terminal,
} from "@vmly/core";
export { BUILTIN_TEMPLATES, isMachineError, MachineError } from "@vmly/core";
export { fetchRoutes, MemoryFs, wispBackend } from "unkernel/web";
