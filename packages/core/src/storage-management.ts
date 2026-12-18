/** Shared result types for named storage management (Node CLI/SDK and web helpers). */
import type { OfficialTemplateName, TemplateBase } from "./templates.ts";

export type StorageStatus = "ready" | "in-use" | "corrupt" | "missing-disk" | "orphan";

/** A named storage as reported by `listStorages()`. */
export interface StorageInfo {
	readonly name: string;
	readonly status: StorageStatus;
	readonly base?: TemplateBase;
	readonly template?: OfficialTemplateName | "custom";
	readonly createdAt?: string;
	/** Human-readable detail for non-ready states. */
	readonly detail?: string;
	/** Host process holding the storage lock (Node, when status is "in-use"). */
	readonly pid?: number;
	/** Apparent data disk size in bytes (Node). */
	readonly sizeBytes?: number;
	/** Allocated host bytes for the sparse image (Node: stat.blocks * 512). */
	readonly allocatedBytes?: number;
}

export interface StorageRemoveResult {
	readonly name: string;
	/** Items removed (Node: storage file names; web: metadata key / IndexedDB name). */
	readonly removed: readonly string[];
}

export interface StorageImportOptions {
	/** Target storage name (default: the archive's original name). */
	readonly name?: string;
	/** Replace an existing storage (default false). */
	readonly force?: boolean;
}

export interface StorageImportResult {
	readonly name: string;
	readonly base: TemplateBase;
	readonly template: OfficialTemplateName | "custom";
	readonly createdAt: string;
	readonly replaced: boolean;
	readonly archiveBytes: number;
	readonly bodyBytes: number;
	readonly diskSize: number;
	readonly blocks: number;
}
