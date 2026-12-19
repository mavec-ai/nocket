/**
 * @nocket/web — nocket in the browser: a portable Linux machine in WebAssembly.
 *
 * ```js
 * import { Machine } from "@nocket/web";
 * const vm = await Machine.boot();
 * const { stdout } = await vm.exec("uname -a");
 * await vm.stop();
 * ```
 */

import type {
	MachineConstructor,
	Machine as MachineInstance,
	StorageRemoveResult,
} from "@nocket/core";
import { createNocket } from "@nocket/core";
import { createWebRuntime, type WebRuntimeOptions } from "./runtime.ts";
import type {
	WebStorageImportOptions,
	WebStorageImportResult,
	WebStorageInfo,
	WebStorageMigrationOptions,
	WebStorageMigrationResult,
} from "./storage.ts";

const runtime = createWebRuntime();
const nocket = createNocket(runtime);

/**
 * Create a web `Machine` class with an explicit kernel transport
 * (`"auto"` worker with inline fallback, `"worker"` or `"inline"`) and
 * storage policy (`storageBackend: "idb" | "opfs"`, `migrateToOpfs`).
 */
export function createWebNocket(options?: WebRuntimeOptions): { Machine: MachineConstructor } {
	return createNocket(createWebRuntime(options));
}

/** List named storages on this origin, including locked/corrupt/orphan entries. */
export function listStorages(): Promise<WebStorageInfo[]> {
	return runtime.storageController.list();
}

/** Delete a named storage on this origin (refused while a machine holds it). */
export function removeStorage(name: string): Promise<StorageRemoveResult> {
	return runtime.storageController.remove(name);
}

/** Export a named storage as a portable `.nocket` archive Blob. */
export function exportStorage(name: string): Promise<Blob> {
	return runtime.storageController.exportArchive(name);
}

/** Import a `.nocket` archive into this origin (refuses existing storage unless `force`). */
export function importStorage(
	archive: Blob | ArrayBuffer | Uint8Array,
	options?: WebStorageImportOptions,
): Promise<WebStorageImportResult> {
	return runtime.storageController.importArchive(archive, options);
}

/** Migrate an IndexedDB storage to OPFS (one way; preserves snapshots/disk identity). */
export function migrateStorage(
	name: string,
	options?: WebStorageMigrationOptions,
): Promise<WebStorageMigrationResult> {
	return runtime.storageController.migrate(name, options);
}

/** Boot, control and stop a Linux machine (`await Machine.boot()`). */
export const Machine = nocket.Machine;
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
	StorageImportOptions,
	StorageImportResult,
	StorageInfo,
	StorageOption,
	StorageRemoveResult,
	StorageStatus,
	TemplateAlias,
	TemplateBase,
	TemplatePathRef,
	TemplateRef,
	TemplateUrlRef,
	Terminal,
} from "@nocket/core";
export { isMachineError, MachineError, OFFICIAL_TEMPLATES, officialTemplate } from "@nocket/core";
export { fetchRoutes, MemoryFs, wispBackend } from "unkernel/web";
export type { WebRuntime, WebRuntimeOptions, WebTransport } from "./runtime.ts";
export type {
	WebStorageBackend,
	WebStorageImportOptions,
	WebStorageImportResult,
	WebStorageInfo,
	WebStorageMigrationOptions,
	WebStorageMigrationProgress,
	WebStorageMigrationResult,
} from "./storage.ts";
