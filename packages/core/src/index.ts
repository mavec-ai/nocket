/**
 * @vmly/core — the universal vmly API: a portable Linux machine in WebAssembly.
 *
 * Platform packages (`vmly` for Node, `@vmly/web` for browsers) create a
 * `Machine` class bound to their runtime:
 *
 * ```ts
 * import { createVmly } from "@vmly/core";
 * const { Machine } = createVmly(runtime);
 * ```
 */

export type { MachineErrorCode, MachineErrorOptions } from "./errors.ts";
export { isMachineError, MachineError } from "./errors.ts";
export { createVmly } from "./machine.ts";
export type { BuiltinTemplate, Recipe, RecipeStep } from "./recipes.ts";
export { BUILTIN_TEMPLATES, getRecipe, isBuiltinTemplate } from "./recipes.ts";
export type {
	Runtime,
	RuntimeDownloadProgress,
	RuntimeEndpointTarget,
	RuntimeStorage,
	RuntimeSupports,
	TemplateSnapshotStore,
} from "./runtime.ts";
export type {
	BootOptions,
	Endpoint,
	ExecOptions,
	ExecResult,
	ExitStatus,
	FsApi,
	FsEntry,
	FsEntryType,
	Machine,
	MachineConstructor,
	MachineInfo,
	MachineState,
	NetworkPolicy,
	NetworkPolicyRule,
	Process,
	ProgressEvent,
	ProgressStage,
	RunOptions,
	ShellOptions,
	Snapshot,
	SpawnOptions,
	StorageOption,
	TemplatePathRef,
	TemplateRef,
	TemplateUrlRef,
	Terminal,
} from "./types.ts";
