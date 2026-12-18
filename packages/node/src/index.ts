/**
 * `@nocket/node` — the Node SDK: a portable Linux machine in WebAssembly.
 *
 * ```ts
 * import { Machine } from "@nocket/node";
 * const vm = await Machine.boot();
 * const { stdout } = await vm.exec("uname -a");
 * await vm.stop();
 * ```
 *
 * The runtime factory and template helpers live in `@nocket/node/runtime`.
 */

import type { MachineConstructor, Machine as MachineInstance } from "@nocket/core";
import { createNocket } from "@nocket/core";
import { createNodeRuntime, type NodeRuntimeOptions } from "./runtime.ts";

const nocket = createNocket(createNodeRuntime());

/** Boot, control and stop a Linux machine (`await Machine.boot()`). */
export const Machine = nocket.Machine;
export type Machine = MachineInstance;

/**
 * Create a Node-bound `Machine` class with its own runtime options, for example
 * a per-instance cache directory: `createNode({ cacheDir: "/tmp/agent-1" })`.
 * The default `Machine` export uses one shared cache directory.
 */
export function createNode(options?: NodeRuntimeOptions): { Machine: MachineConstructor } {
	return createNocket(createNodeRuntime(options));
}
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
	NetworkPolicy,
	NetworkPolicyRule,
	OfficialTemplate,
	OfficialTemplateName,
	Process,
	ProgressEvent,
	ProgressStage,
	RunOptions,
	RuntimeSupports,
	ShellOptions,
	Snapshot,
	SpawnOptions,
	StorageOption,
	TemplateAlias,
	TemplateBase,
	TemplatePathRef,
	TemplateRef,
	TemplateUrlRef,
	Terminal,
} from "@nocket/core";
export { isMachineError, MachineError, OFFICIAL_TEMPLATES, officialTemplate } from "@nocket/core";
export { MemoryFs } from "unkernel";
export { nodeFs } from "unkernel/node";
export type { NodeRuntime, NodeRuntimeOptions } from "./runtime.ts";
