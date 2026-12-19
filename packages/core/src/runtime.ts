/**
 * The contract between `@nocket/core` and a platform runtime (Node, browser,
 * later native shells). Core owns the Machine semantics; runtimes own the
 * kernel factory, template storage and host endpoints.
 */

import type {
	CreateKernelOptions,
	DiskSpec,
	DistroSource,
	GuestSocket,
	KernelHandle,
	NetBackend,
	SupportReport,
} from "unkernel";
import type { OfficialTemplateName, TemplateBase } from "./templates.ts";
import type { Endpoint, RuntimeSupports } from "./types.ts";

export interface RuntimeDownloadProgress {
	loaded?: number;
	total?: number;
	/** True for the final event of a successful resolve. */
	done?: boolean;
	/** With done: whether the image was already cached. */
	cached?: boolean;
}

/** Metadata of a named persistent storage (data disk). */
export interface StorageMetadata {
	readonly name: string;
	/** Guest root the disk was created for. */
	readonly base: TemplateBase;
	/** Canonical template that owns the storage ("custom" for distro images). */
	readonly template: OfficialTemplateName | "custom";
}

/** What a caller wants from a storage when opening or creating it. */
export interface StorageCreate {
	readonly base: TemplateBase;
	readonly template: OfficialTemplateName | "custom";
}

/**
 * A locked, open storage. The lock is held until `release()` (or process
 * exit); the runtime releases it when a kernel stops and reacquires it on
 * restore/reset.
 */
export interface RuntimeStorageLease {
	readonly disks: DiskSpec[];
	readonly info: StorageMetadata;
	/** Release the lock. Idempotent. */
	release(): Promise<void>;
}

/** Boot facts a runtime may use when opening persistent storage. */
export interface RuntimeStorageOpenContext {
	/** True when the boot uses a custom network backend or policy. */
	readonly customNet: boolean;
}

/**
 * Persistent machine storage (data disks). A storage belongs to one base;
 * `open()` atomically locks it, validates or creates metadata, and rejects
 * with `E_STORAGE` when it is in use, belongs to another base, or is corrupt.
 */
export interface RuntimeStorage {
	/** Read metadata without locking; `undefined` when the storage does not exist. */
	inspect(name: string): Promise<StorageMetadata | undefined>;
	open(
		name: string,
		create: StorageCreate,
		context?: RuntimeStorageOpenContext,
	): Promise<RuntimeStorageLease>;
}

export interface RuntimeEndpointTarget {
	/** The guest TCP port. */
	port: number;
	/** Open a raw stream to a TCP server on the guest's 127.0.0.1. */
	connect(): Promise<GuestSocket>;
}

export interface Runtime {
	/** Platform name: "node", "web", … */
	readonly name: string;
	/** nocket package version. */
	readonly version: string;
	/** Pinned unkernel engine version. */
	readonly engineVersion: string;
	readonly supports: RuntimeSupports;
	/** Base directory for caches, when the platform has one. */
	cacheDir?(): string | undefined;
	checkSupport(): Promise<SupportReport>;
	createKernel(options: CreateKernelOptions): Promise<KernelHandle>;
	/** Backend used for `net: "auto"` (fresh instance per machine start). */
	defaultNet?(): NetBackend | undefined;
	/** Resolve a built-in distro image ("alpine"); undefined when the platform cannot. */
	resolveDistro(
		name: "alpine",
		onProgress?: (progress: RuntimeDownloadProgress) => void,
		signal?: AbortSignal,
	): Promise<DistroSource | undefined>;
	readonly storage?: RuntimeStorage;
	createEndpoint?(target: RuntimeEndpointTarget): Promise<Endpoint>;
}
