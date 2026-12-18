/**
 * @nocket/core — the universal nocket API: a portable Linux machine in WebAssembly.
 *
 * Platform packages (`@nocket/node` for Node, `@nocket/web` for browsers) create
 * a `Machine` class bound to their runtime:
 *
 * ```ts
 * import { createNocket } from "@nocket/core";
 * const { Machine } = createNocket(runtime);
 * ```
 */

export type { MachineErrorCode, MachineErrorOptions } from "./errors.ts";
export { isMachineError, MachineError } from "./errors.ts";
export { createNocket } from "./machine.ts";
export type {
	Runtime,
	RuntimeDownloadProgress,
	RuntimeEndpointTarget,
	RuntimeStorage,
	RuntimeStorageLease,
	StorageCreate,
	StorageMetadata,
} from "./runtime.ts";
export type {
	OfficialTemplate,
	OfficialTemplateName,
	TemplateAlias,
	TemplateBase,
} from "./templates.ts";
export { OFFICIAL_TEMPLATES, officialTemplate } from "./templates.ts";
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
	RuntimeSupports,
	ShellOptions,
	Snapshot,
	SpawnOptions,
	StorageOption,
	TemplatePathRef,
	TemplateRef,
	TemplateUrlRef,
	Terminal,
} from "./types.ts";
