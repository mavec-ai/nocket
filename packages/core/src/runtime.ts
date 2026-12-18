/**
 * The contract between `@vmly/core` and a platform runtime (Node, browser,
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
import type { Endpoint } from "./types.ts";

export interface RuntimeSupports {
	/** Persistent data disks (storage: "persist" | { name }). */
	storage: boolean;
	/** Cached snapshot templates for ephemeral recipe boots. */
	snapshotTemplates: boolean;
	/** Real loopback TCP endpoints for `expose()` (otherwise fetch over vsock). */
	hostEndpoints: boolean;
}

export interface RuntimeDownloadProgress {
	loaded?: number;
	total?: number;
	/** True for the final event of a successful resolve. */
	done?: boolean;
	/** With done: whether the image was already cached. */
	cached?: boolean;
}

/** Where built-in recipe snapshots are cached (Node files; no-op elsewhere). */
export interface TemplateSnapshotStore {
	get(key: string): Promise<Uint8Array | undefined>;
	put(key: string, bytes: Uint8Array): Promise<void>;
}

/** Persistent machine storage (data disks). */
export interface RuntimeStorage {
	prepare(name: string): Promise<{ disks: DiskSpec[] }>;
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
	/** vmly package version. */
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
	readonly templateSnapshot: TemplateSnapshotStore;
	readonly storage?: RuntimeStorage;
	createEndpoint?(target: RuntimeEndpointTarget): Promise<Endpoint>;
}
