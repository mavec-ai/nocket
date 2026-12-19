/**
 * Browser persistent storage for `@nocket/web`.
 *
 * A named storage is an engine data disk kept in IndexedDB (default) or the
 * origin private file system (OPFS, opt-in, worker-hosted kernels). Metadata
 * lives in localStorage; record version 2 names the backend and the exact
 * engine disk id (`nocket.<name>-v1` legacy/migrated or a new unique
 * `v1@<16 hex>` generation). Legacy version 1 records are read as IndexedDB
 * `nocket.<name>-v1` disks. An exclusive Web Lock (plus an in-realm set for
 * same-tab opens) keeps two machines/tabs from opening one storage at once.
 * New storage metadata is committed only after the kernel booted and the disk
 * verified; failed boots discard the pending disk and leave no metadata.
 */

import type {
	OfficialTemplateName,
	RuntimeStorage,
	RuntimeStorageLease,
	RuntimeStorageOpenContext,
	StorageCreate,
	StorageImportOptions,
	StorageImportResult,
	StorageInfo,
	StorageMetadata,
	StorageRemoveResult,
	TemplateBase,
} from "@nocket/core";
import { MachineError, STORAGE_NAME_PATTERN } from "@nocket/core";
import type { DiskSpec } from "unkernel";
import enginePackageJson from "unkernel/package.json" with { type: "json" };
import {
	DiskInUseError,
	dataDiskInfo,
	IdbStore,
	isZeroBlock,
	OPFS_EXTENT,
	OpfsUnavailableError,
	opfsAvailable,
	opfsBlocker,
} from "unkernel/web";
import {
	listOpfsDiskIds,
	OpfsFormatError,
	OpfsNotFoundError,
	readOpfsBlocks,
	removeOpfsDiskDirectory,
	writeOpfsDisk,
} from "./opfs.ts";
import { buildStorageArchive, readStorageArchive } from "./storage-archive.ts";

const STORAGE_NAME = STORAGE_NAME_PATTERN;
const BASES: readonly TemplateBase[] = ["base", "alpine", "custom"];
const STORAGE_PREFIX = "nocket:storage:";
/** Prefix of engine data disk names owned by Nocket storages. */
const DISK_NAME_PREFIX = "nocket.";
const DISK_VERSION = "v1";
const GENERATION_VERSION = /^v1@[0-9a-f]{16}$/;
const LEGACY_RECORD_VERSION = 1;
const RECORD_VERSION = 2;
const DISK_DELETE_TIMEOUT_MS = 2000;
const MIGRATION_BATCH = 512;

export type WebStorageBackend = "idb" | "opfs";

export interface PendingWebStorage {
	readonly record: WebStorageRecord;
}

export interface StorageDiskRef {
	readonly diskId: string;
	readonly storageName: string;
	readonly backend: WebStorageBackend;
	readonly pending?: PendingWebStorage;
}

export interface WebStorageInfo extends StorageInfo {
	/** Backend holding the disk (or the single orphan artifact type). */
	readonly backend?: WebStorageBackend;
}

export interface WebStorageImportOptions extends StorageImportOptions {
	/** Target backend for the imported disk (default: the runtime's configured backend). */
	readonly backend?: WebStorageBackend;
}

export interface WebStorageImportResult extends StorageImportResult {
	readonly backend: WebStorageBackend;
}

export interface WebStorageMigrationProgress {
	readonly name: string;
	readonly done: number;
	readonly total: number;
}

export interface WebStorageMigrationOptions {
	readonly onProgress?: (progress: WebStorageMigrationProgress) => void;
}

export interface WebStorageMigrationResult {
	readonly name: string;
	readonly from: "idb";
	readonly to: "opfs";
	/** Non-zero disk blocks written to OPFS. */
	readonly blocks: number;
	/** Extent-file bytes written. */
	readonly bytes: number;
	readonly diskName: string;
	readonly diskVersion: string;
	readonly uid: string;
	readonly gen: number;
}

export interface WebStorageControllerOptions {
	/** Backend for new storages and imports (default "idb"). */
	readonly backend?: WebStorageBackend;
	/** Migrate an existing IndexedDB storage to OPFS when it is opened. */
	readonly migrateToOpfs?: boolean;
	readonly onMigrationProgress?: (progress: WebStorageMigrationProgress) => void;
	/** Resolve when OPFS storage can be created/opened (worker + OPFS ready). */
	readonly checkOpfsReady?: () => Promise<void>;
}

export interface WebStorageController {
	readonly storage: RuntimeStorage;
	/** Backend used for new storages and default imports. */
	readonly backend: WebStorageBackend;
	/** New storages opened by a boot that have not been committed yet. */
	pendingFor(disks: readonly unknown[] | undefined): PendingWebStorage[];
	/** Nocket data disks present in a createKernel call. */
	storageDisks(disks: readonly unknown[] | undefined): StorageDiskRef[];
	/** Verify the booted disk and write metadata for a newly created storage. */
	commit(pending: PendingWebStorage): Promise<void>;
	/** Best-effort cleanup of disks created by failed boots. */
	discard(pending: readonly PendingWebStorage[]): Promise<void>;
	/** List storages on this origin, including corrupt/orphan/locked entries. */
	list(): Promise<WebStorageInfo[]>;
	/** Delete a stored disk and its metadata (refused while a machine holds it). */
	remove(name: string): Promise<StorageRemoveResult>;
	/** Export a stored disk as a `.nocket` archive Blob. */
	exportArchive(name: string): Promise<Blob>;
	/** Import a `.nocket` archive (refuses to replace existing storage unless `force`). */
	importArchive(
		archive: Blob | ArrayBuffer | Uint8Array,
		options?: WebStorageImportOptions,
	): Promise<WebStorageImportResult>;
	/** Copy an existing IndexedDB storage to OPFS (one way, preserving disk identity). */
	migrate(name: string, options?: WebStorageMigrationOptions): Promise<WebStorageMigrationResult>;
}

export interface WebStorageRecord {
	version: 2;
	name: string;
	base: TemplateBase;
	template: OfficialTemplateName | "custom";
	createdAt: string;
	backend: WebStorageBackend;
	diskName: string;
	diskVersion: string;
}

interface HeldWebLock {
	release(): Promise<void>;
}

type DiskProbe =
	| { exists: false }
	| {
			exists: true;
			valid: boolean;
			inUse?: boolean;
			size?: number;
			detail?: string;
	  };

interface StorageArtifacts {
	idb: string[];
	opfs: string[];
}

function optionError(message: string, hint?: string): MachineError {
	return new MachineError("E_OPTION", message, hint === undefined ? {} : { hint });
}

function storageError(message: string, hint: string, cause?: unknown): MachineError {
	return new MachineError("E_STORAGE", message, {
		hint,
		...(cause !== undefined ? { cause } : {}),
	});
}

function unsupportedError(message: string, hint: string, cause?: unknown): MachineError {
	return new MachineError("E_UNSUPPORTED", message, {
		hint,
		...(cause !== undefined ? { cause } : {}),
	});
}

function errorSummary(error: unknown): string {
	if (error instanceof Error) {
		return error.message.length > 0 ? error.message : error.name || String(error);
	}
	return String(error);
}

function isQuotaError(error: unknown): boolean {
	return error instanceof Error && error.name === "QuotaExceededError";
}

function isInUseDomError(error: unknown): boolean {
	return error instanceof Error && error.name === "NoModificationAllowedError";
}

function wrapStorage(error: unknown, message: string): MachineError {
	if (error instanceof MachineError) {
		return error;
	}
	if (isQuotaError(error)) {
		return quotaStorageError(message, error);
	}
	return storageError(
		`${message}: ${errorSummary(error)}`,
		"Check that the browser allows site storage (IndexedDB, OPFS and localStorage) for this origin and that saved data is compatible.",
		error,
	);
}

function quotaStorageError(action: string, cause?: unknown): MachineError {
	return storageError(
		cause === undefined
			? `${action}: not enough browser storage quota`
			: `${action}: browser storage quota exceeded (${errorSummary(cause)})`,
		"Free browser storage (or export/remove old storages) and try again; the existing storage was left untouched.",
		cause,
	);
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) {
		return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
	}
	if (bytes >= 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	}
	if (bytes >= 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${bytes} B`;
}

function incompatibleStorageError(message: string): MachineError {
	return new MachineError("E_UNSUPPORTED", message, {
		hint: 'Use a modern browser with IndexedDB, localStorage and Web Locks, or storage: "ephemeral" (the default).',
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function templateForBase(base: TemplateBase): OfficialTemplateName | "custom" {
	if (base === "base") {
		return "@nocket/base";
	}
	if (base === "alpine") {
		return "@nocket/alpine";
	}
	return "custom";
}

function validateName(name: string): void {
	if (typeof name !== "string" || !STORAGE_NAME.test(name)) {
		throw optionError(
			`invalid storage name: ${JSON.stringify(name)}`,
			"Use 1–64 characters from letters, digits, dot, underscore or hyphen, starting with a letter or digit.",
		);
	}
}

function validateCreate(create: StorageCreate): void {
	if (!isRecord(create) || !BASES.includes(create.base)) {
		throw optionError(
			`invalid storage base: ${JSON.stringify(isRecord(create) ? create.base : undefined)}`,
			`Storage bases: ${BASES.join(", ")}.`,
		);
	}
	if (create.template !== templateForBase(create.base)) {
		throw optionError(
			`storage template ${JSON.stringify(create.template)} does not match base ${JSON.stringify(create.base)}`,
		);
	}
}

function validateBackend(value: unknown, label = "storage backend"): WebStorageBackend {
	if (value !== "idb" && value !== "opfs") {
		throw optionError(`${label} must be "idb" or "opfs"`, 'Use "idb" (default) or "opfs".');
	}
	return value;
}

function localStorageOrThrow(): Storage {
	try {
		const storage = globalThis.localStorage;
		if (storage === undefined || storage === null || typeof storage.getItem !== "function") {
			throw new Error("localStorage is not available");
		}
		return storage;
	} catch {
		throw incompatibleStorageError("persistent storage needs browser localStorage");
	}
}

function indexedDbOrThrow(): IDBFactory {
	try {
		const idb = globalThis.indexedDB;
		if (idb === undefined || idb === null || typeof idb.open !== "function") {
			throw new Error("IndexedDB is not available");
		}
		return idb;
	} catch {
		throw incompatibleStorageError("persistent storage needs browser IndexedDB");
	}
}

function recordKey(name: string): string {
	return `${STORAGE_PREFIX}${name}`;
}

function diskNameFor(name: string): string {
	return `${DISK_NAME_PREFIX}${name}`;
}

function storageNameFromDiskName(diskName: string): string | undefined {
	if (!diskName.startsWith(DISK_NAME_PREFIX)) {
		return undefined;
	}
	const name = diskName.slice(DISK_NAME_PREFIX.length);
	return name.length > 0 ? name : undefined;
}

function parseDiskId(
	diskId: string,
): { storageName: string; diskName: string; diskVersion: string } | undefined {
	if (!diskId.startsWith(DISK_NAME_PREFIX)) {
		return undefined;
	}
	const generationAt = diskId.lastIndexOf("-v1@");
	if (generationAt >= DISK_NAME_PREFIX.length) {
		const suffix = diskId.slice(generationAt + "-v1@".length);
		if (!/^[0-9a-f]{16}$/.test(suffix)) {
			return undefined;
		}
		const storageName = diskId.slice(DISK_NAME_PREFIX.length, generationAt);
		if (!STORAGE_NAME.test(storageName)) {
			return undefined;
		}
		return {
			storageName,
			diskName: diskNameFor(storageName),
			diskVersion: `v1@${suffix}`,
		};
	}
	if (diskId.endsWith(`-${DISK_VERSION}`)) {
		const storageName = diskId.slice(DISK_NAME_PREFIX.length, -(DISK_VERSION.length + 1));
		if (!STORAGE_NAME.test(storageName)) {
			return undefined;
		}
		return {
			storageName,
			diskName: diskNameFor(storageName),
			diskVersion: DISK_VERSION,
		};
	}
	return undefined;
}

function diskIdFor(name: string, diskVersion: string): string {
	return `${diskNameFor(name)}-${diskVersion}`;
}

function recordDiskId(record: Pick<WebStorageRecord, "diskName" | "diskVersion">): string {
	return `${record.diskName}-${record.diskVersion}`;
}

function newDiskVersion(): string {
	let hex = "";
	for (const byte of crypto.getRandomValues(new Uint8Array(8))) {
		hex += byte.toString(16).padStart(2, "0");
	}
	return `v1@${hex}`;
}

function dataDiskSpec(
	record: Pick<WebStorageRecord, "diskName" | "diskVersion" | "backend">,
): DiskSpec {
	return {
		kind: "data",
		template: "bundled",
		name: record.diskName,
		version: record.diskVersion,
		backend: record.backend,
	};
}

function toMetadata(record: WebStorageRecord): StorageMetadata {
	return { name: record.name, base: record.base, template: record.template };
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function identityPattern(diskId: string): RegExp {
	return new RegExp(`^${escapeRegExp(diskId)} size=(\\d+) bs=4096$`);
}

function diskDatabaseName(diskId: string): string {
	return `kwdisk:${diskId}`;
}

function diskLabel(record: Pick<WebStorageRecord, "backend" | "diskName" | "diskVersion">): string {
	const diskId = recordDiskId(record);
	return record.backend === "opfs"
		? `OPFS kwdisk/${diskId}`
		: `IndexedDB ${diskDatabaseName(diskId)}`;
}

function corruptMetadataError(name: string, cause?: unknown): MachineError {
	return storageError(
		`metadata for storage "${name}" is corrupt (localStorage ${recordKey(name)})`,
		"Remove the localStorage key and the storage's disk data to start over, or use another storage name.",
		cause,
	);
}

function invalidMetadataError(name: string): MachineError {
	return storageError(
		`metadata for storage "${name}" is invalid (localStorage ${recordKey(name)})`,
		"Remove the localStorage key and the storage's disk data to start over, or use another storage name.",
	);
}

function parseRecord(name: string, raw: string): WebStorageRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw corruptMetadataError(name, error);
	}
	if (!isRecord(parsed)) {
		throw corruptMetadataError(name);
	}
	const base = parsed.base as TemplateBase;
	const commonValid =
		parsed.name === name &&
		typeof parsed.base === "string" &&
		BASES.includes(base) &&
		parsed.template === templateForBase(base) &&
		typeof parsed.createdAt === "string" &&
		!Number.isNaN(Date.parse(parsed.createdAt));
	if (!commonValid) {
		throw invalidMetadataError(name);
	}
	const createdAt = parsed.createdAt as string;
	if (parsed.version === LEGACY_RECORD_VERSION) {
		return {
			version: RECORD_VERSION,
			name,
			base,
			template: templateForBase(base),
			createdAt,
			backend: "idb",
			diskName: diskNameFor(name),
			diskVersion: DISK_VERSION,
		};
	}
	if (parsed.version !== RECORD_VERSION) {
		throw invalidMetadataError(name);
	}
	const backend = parsed.backend;
	if (backend !== "idb" && backend !== "opfs") {
		throw invalidMetadataError(name);
	}
	if (parsed.diskName !== diskNameFor(name)) {
		throw invalidMetadataError(name);
	}
	const diskVersion = parsed.diskVersion;
	if (
		typeof diskVersion !== "string" ||
		(diskVersion !== DISK_VERSION && !GENERATION_VERSION.test(diskVersion))
	) {
		throw invalidMetadataError(name);
	}
	return {
		version: RECORD_VERSION,
		name,
		base,
		template: templateForBase(base),
		createdAt,
		backend,
		diskName: diskNameFor(name),
		diskVersion,
	};
}

function readRecord(name: string): WebStorageRecord | undefined {
	const storage = localStorageOrThrow();
	let raw: string | null;
	try {
		raw = storage.getItem(recordKey(name));
	} catch (error) {
		throw wrapStorage(error, `cannot read metadata for storage "${name}"`);
	}
	if (raw === null) {
		return undefined;
	}
	return parseRecord(name, raw);
}

function writeRecord(record: WebStorageRecord): void {
	const storage = localStorageOrThrow();
	try {
		storage.setItem(recordKey(record.name), `${JSON.stringify(record)}\n`);
	} catch (error) {
		throw wrapStorage(error, `cannot write metadata for storage "${record.name}"`);
	}
}

/**
 * Inspect an IndexedDB data disk without creating it: open the existing
 * database at version 1, or abort a new-database upgrade to detect that it is
 * missing.
 */
function probeIdbDisk(diskId: string, name: string): Promise<DiskProbe> {
	let idb: IDBFactory;
	try {
		idb = indexedDbOrThrow();
	} catch (error) {
		return Promise.reject(error);
	}
	const dbName = diskDatabaseName(diskId);
	const expectedIdentity = identityPattern(diskId);
	return new Promise<DiskProbe>((resolve, reject) => {
		let creating = false;
		let request: IDBOpenDBRequest;
		try {
			request = idb.open(dbName, 1);
		} catch (error) {
			reject(wrapStorage(error, `cannot read storage "${name}"`));
			return;
		}
		request.onupgradeneeded = () => {
			creating = true;
			try {
				request.transaction?.abort();
			} catch {
				// The error/abort event below settles the probe.
			}
		};
		request.onerror = () => {
			if (creating) {
				resolve({ exists: false });
				return;
			}
			reject(wrapStorage(request.error, `cannot read storage "${name}"`));
		};
		request.onsuccess = () => {
			const db = request.result;
			if (creating) {
				db.close();
				resolve({ exists: false });
				return;
			}
			try {
				const tx = db.transaction("meta", "readonly");
				const meta = tx.objectStore("meta");
				const identityRequest = meta.get("identity");
				const initializedRequest = meta.get("initialized");
				tx.oncomplete = () => {
					const identity = identityRequest.result;
					const initialized = initializedRequest.result === true;
					db.close();
					const match =
						initialized && typeof identity === "string" ? expectedIdentity.exec(identity) : null;
					resolve({
						exists: true,
						valid: match !== null,
						...(match?.[1] !== undefined ? { size: Number(match[1]) } : {}),
					});
				};
				tx.onerror = () => {
					db.close();
					resolve({ exists: true, valid: false });
				};
				tx.onabort = () => {
					db.close();
					resolve({ exists: true, valid: false });
				};
			} catch {
				db.close();
				resolve({ exists: true, valid: false });
			}
		};
	});
}

async function probeOpfsDisk(record: WebStorageRecord): Promise<DiskProbe> {
	let info: Awaited<ReturnType<typeof dataDiskInfo>>;
	try {
		info = await dataDiskInfo({
			name: record.diskName,
			version: record.diskVersion,
			backend: "opfs",
		});
	} catch (error) {
		if (error instanceof OpfsUnavailableError) {
			throw unsupportedError(
				`cannot read storage "${record.name}": ${error.message}`,
				'OPFS storage needs a secure context and browser OPFS support; use storageBackend: "idb" for the IndexedDB fallback.',
				error,
			);
		}
		throw wrapStorage(error, `cannot read storage "${record.name}"`);
	}
	if (!info.exists) {
		return { exists: false };
	}
	if (info.inUse) {
		return {
			exists: true,
			valid: false,
			inUse: true,
			detail: "OPFS disk is open in another tab or worker",
		};
	}
	const valid =
		info.complete === true &&
		info.identity !== undefined &&
		info.size !== undefined &&
		info.size > 0 &&
		info.size % 4096 === 0;
	let detail: string | undefined;
	if (!valid) {
		detail = info.complete
			? `identity does not match ${record.diskName}-${record.diskVersion}`
			: "OPFS disk format is incomplete or corrupt";
	}
	return {
		exists: true,
		valid,
		...(info.size !== undefined ? { size: info.size } : {}),
		...(detail !== undefined ? { detail } : {}),
	};
}

function probeRecordDisk(record: WebStorageRecord): Promise<DiskProbe> {
	return record.backend === "opfs"
		? probeOpfsDisk(record)
		: probeIdbDisk(recordDiskId(record), record.name);
}

function deleteDiskDatabase(diskId: string): Promise<void> {
	if (typeof indexedDB !== "object" || indexedDB === null) {
		return Promise.resolve();
	}
	return new Promise<void>((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			resolve();
		};
		timer = setTimeout(finish, DISK_DELETE_TIMEOUT_MS);
		try {
			const request = indexedDB.deleteDatabase(diskDatabaseName(diskId));
			request.onsuccess = finish;
			request.onerror = finish;
			request.onblocked = finish;
		} catch {
			finish();
		}
	});
}

/** Delete an IndexedDB database and reject when the deletion fails or is blocked. */
function deleteDiskDatabaseRequired(diskId: string): Promise<void> {
	let idb: IDBFactory;
	try {
		idb = indexedDbOrThrow();
	} catch (error) {
		return Promise.reject(error);
	}
	return new Promise<void>((resolve, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (error?: unknown): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			if (error === undefined) {
				resolve();
			} else {
				reject(
					error instanceof MachineError
						? error
						: storageError(
								`cannot delete IndexedDB ${diskDatabaseName(diskId)}: ${errorSummary(error)}`,
								"Close other tabs that still use this storage, then try again.",
								error,
							),
				);
			}
		};
		timer = setTimeout(
			() => finish(new Error("timed out waiting for IndexedDB to delete the database")),
			5000,
		);
		try {
			const request = idb.deleteDatabase(diskDatabaseName(diskId));
			request.onsuccess = () => finish();
			request.onerror = () => finish(request.error ?? new Error("IndexedDB deleteDatabase failed"));
			request.onblocked = () =>
				finish(new Error("the database is still open in another connection"));
		} catch (error) {
			finish(error);
		}
	});
}

async function listIdbDiskIds(): Promise<string[]> {
	if (typeof indexedDB !== "object" || indexedDB === null) {
		return [];
	}
	if (typeof indexedDB.databases !== "function") {
		return [];
	}
	try {
		const databases = await indexedDB.databases();
		const ids: string[] = [];
		for (const database of databases) {
			const dbName = database.name ?? "";
			if (!dbName.startsWith("kwdisk:")) {
				continue;
			}
			const diskId = dbName.slice("kwdisk:".length);
			if (parseDiskId(diskId) !== undefined) {
				ids.push(diskId);
			}
		}
		return ids;
	} catch {
		return [];
	}
}

async function listOpfsIdsSafe(): Promise<string[]> {
	if (opfsBlocker() !== null) {
		return [];
	}
	try {
		return (await listOpfsDiskIds()).filter((id) => parseDiskId(id) !== undefined);
	} catch {
		return [];
	}
}

async function discoverArtifacts(name: string): Promise<StorageArtifacts> {
	const idb = new Set<string>();
	const opfs = new Set<string>();
	const [idbIds, opfsIds] = await Promise.all([listIdbDiskIds(), listOpfsIdsSafe()]);
	for (const diskId of idbIds) {
		const parsed = parseDiskId(diskId);
		if (parsed?.storageName === name) {
			idb.add(diskId);
		}
	}
	for (const diskId of opfsIds) {
		const parsed = parseDiskId(diskId);
		if (parsed?.storageName === name) {
			opfs.add(diskId);
		}
	}
	if (
		typeof indexedDB !== "object" ||
		indexedDB === null ||
		typeof indexedDB.databases !== "function"
	) {
		const legacyId = diskIdFor(name, DISK_VERSION);
		try {
			const probe = await probeIdbDisk(legacyId, name);
			if (probe.exists) {
				idb.add(legacyId);
			}
		} catch {
			// Best-effort discovery when indexedDB.databases() is unavailable.
		}
	}
	return {
		idb: [...idb].sort((left, right) => left.localeCompare(right)),
		opfs: [...opfs].sort((left, right) => left.localeCompare(right)),
	};
}

function artifactLabels(artifacts: StorageArtifacts): string[] {
	return [
		...artifacts.idb.map((diskId) => `IndexedDB ${diskDatabaseName(diskId)}`),
		...artifacts.opfs.map((diskId) => `OPFS kwdisk/${diskId}`),
	];
}

async function cleanupIdbQuietly(diskId: string): Promise<void> {
	await deleteDiskDatabase(diskId).catch(() => undefined);
}

async function cleanupOpfsQuietly(diskId: string): Promise<void> {
	await removeOpfsDiskDirectory(diskId).catch(() => undefined);
}

async function cleanupRecordQuietly(
	record: Pick<WebStorageRecord, "backend" | "diskName" | "diskVersion">,
): Promise<void> {
	const diskId = recordDiskId(record);
	if (record.backend === "opfs") {
		await cleanupOpfsQuietly(diskId);
	} else {
		await cleanupIdbQuietly(diskId);
	}
}

function opfsExtentEnds(entries: Iterable<readonly [number, Uint8Array]>): number {
	const ends = new Map<number, number>();
	for (const [index, data] of entries) {
		if (data.length === 0 || isZeroBlock(data)) {
			continue;
		}
		const start = index * 4096;
		const extent = Math.floor(start / OPFS_EXTENT);
		const end = start - extent * OPFS_EXTENT + data.length;
		if (end > (ends.get(extent) ?? 0)) {
			ends.set(extent, end);
		}
	}
	let need = 0;
	for (const end of ends.values()) {
		need += end;
	}
	return need;
}

async function checkStorageQuota(need: number, action: string): Promise<void> {
	let estimate: StorageEstimate | undefined;
	try {
		estimate = await navigator.storage?.estimate?.();
	} catch {
		return;
	}
	if (
		estimate === undefined ||
		typeof estimate.quota !== "number" ||
		typeof estimate.usage !== "number"
	) {
		return;
	}
	const free = estimate.quota - estimate.usage;
	if (need > free) {
		throw storageError(
			`${action}: not enough browser storage quota (needs ${formatBytes(need)}, ${formatBytes(Math.max(0, free))} free)`,
			"Free browser storage (or export/remove old storages) and try again; the existing storage was left untouched.",
		);
	}
}

async function standaloneOpfsReady(): Promise<void> {
	const blocker = opfsBlocker();
	if (blocker !== null) {
		throw unsupportedError(
			`OPFS storage is not available: ${blocker}`,
			'Use a secure context in a browser with OPFS, or use storageBackend: "idb" (the default).',
		);
	}
	if (!(await opfsAvailable())) {
		throw unsupportedError(
			"OPFS storage is not available: the browser refused the origin private file system",
			'Private windows may refuse OPFS; use storageBackend: "idb" (the default).',
		);
	}
}

export function createWebStorage(options: WebStorageControllerOptions = {}): WebStorageController {
	const defaultBackend = validateBackend(options.backend ?? "idb");
	if (options.migrateToOpfs !== undefined && typeof options.migrateToOpfs !== "boolean") {
		throw optionError(
			"migrateToOpfs must be a boolean",
			"Pass true to migrate IndexedDB storages to OPFS on boot.",
		);
	}
	if (
		options.onMigrationProgress !== undefined &&
		typeof options.onMigrationProgress !== "function"
	) {
		throw optionError("onMigrationProgress must be a function");
	}
	const migrateToOpfs = options.migrateToOpfs === true;
	const onMigrationProgress = options.onMigrationProgress;
	const checkOpfsReady = options.checkOpfsReady ?? standaloneOpfsReady;
	const pending = new Map<string, PendingWebStorage>();
	const heldLocks = new Set<string>();

	const reportProgress = (
		callback: ((progress: WebStorageMigrationProgress) => void) | undefined,
		progress: WebStorageMigrationProgress,
	): void => {
		if (callback === undefined) {
			return;
		}
		try {
			callback(progress);
		} catch {
			// A progress listener must not break migration.
		}
	};

	const inUseError = (name: string): MachineError =>
		storageError(
			`storage "${name}" is in use by another tab or machine`,
			"Wait for the other nocket machine to stop, or use another storage name.",
		);

	const acquireLock = (name: string): Promise<HeldWebLock> => {
		if (heldLocks.has(name)) {
			return Promise.reject(inUseError(name));
		}
		const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
		if (locks === undefined || typeof locks.request !== "function") {
			return Promise.reject(incompatibleStorageError("persistent storage needs the Web Locks API"));
		}
		heldLocks.add(name);
		let settled = false;
		let releaseCallback: (() => void) | undefined;
		let released = false;
		let requestPromise: Promise<unknown>;
		const lockName = `nocket:storage:${name}`;
		return new Promise<HeldWebLock>((resolve, reject) => {
			const handle: HeldWebLock = {
				async release(): Promise<void> {
					if (released) {
						return;
					}
					released = true;
					heldLocks.delete(name);
					releaseCallback?.();
					await requestPromise.catch(() => undefined);
				},
			};
			try {
				requestPromise = locks.request(lockName, { ifAvailable: true }, async (lock) => {
					if (lock === null) {
						if (!settled) {
							settled = true;
							heldLocks.delete(name);
							reject(inUseError(name));
						}
						return;
					}
					settled = true;
					resolve(handle);
					await new Promise<void>((resolveRelease) => {
						releaseCallback = resolveRelease;
					});
				});
			} catch (error) {
				heldLocks.delete(name);
				if (!settled) {
					settled = true;
					reject(wrapStorage(error, `cannot lock storage "${name}"`));
				}
				return;
			}
			requestPromise.catch((error: unknown) => {
				if (!settled) {
					settled = true;
					heldLocks.delete(name);
					reject(wrapStorage(error, `cannot lock storage "${name}"`));
				}
			});
		});
	};

	const missingDiskError = (name: string, record: WebStorageRecord): MachineError =>
		storageError(
			`storage "${name}" is missing its disk (${diskLabel(record)})`,
			"Remove the storage metadata, or use another storage name.",
		);

	const corruptDiskError = (
		name: string,
		record: WebStorageRecord,
		detail?: string,
	): MachineError =>
		storageError(
			`storage "${name}" has corrupt disk data (${diskLabel(record)})${detail ? `: ${detail}` : ""}`,
			"Remove the browser data for this storage, or use another storage name.",
		);

	const orphanDiskError = (name: string, detail: string): MachineError =>
		storageError(
			`storage "${name}" has a disk but no metadata (${detail})`,
			"Remove the browser data for this storage, or use another storage name.",
		);

	const assertOpfsAllowed = (
		name: string,
		context: RuntimeStorageOpenContext | undefined,
	): void => {
		if (context?.customNet === true) {
			throw unsupportedError(
				`storage "${name}" uses OPFS, which needs the Web Worker transport`,
				'Custom network backends/policies run on the inline transport. Boot without a custom net/policy (browser net "auto" is off), or use storageBackend: "idb" for network machines.',
			);
		}
	};

	const checkOpfsUsable = async (name: string): Promise<void> => {
		try {
			await checkOpfsReady();
		} catch (error) {
			if (error instanceof MachineError) {
				if (error.code === "E_UNSUPPORTED" && !error.message.includes(`"${name}"`)) {
					throw unsupportedError(
						`cannot use OPFS storage "${name}": ${error.message}`,
						error.hint ??
							'Use storageBackend: "idb" (the default) where OPFS or blob workers are unavailable.',
						error,
					);
				}
				throw error;
			}
			throw wrapStorage(error, `cannot use OPFS storage "${name}"`);
		}
	};

	const migrateLocked = async (
		name: string,
		record: WebStorageRecord,
		progress?: (progress: WebStorageMigrationProgress) => void,
	): Promise<{ result: WebStorageMigrationResult; record: WebStorageRecord }> => {
		if (record.backend !== "idb") {
			throw storageError(
				`storage "${name}" already uses OPFS`,
				'OPFS migration is one way; export the storage and import a copy with backend "idb" if you need IndexedDB.',
			);
		}
		const sourceProbe = await probeRecordDisk(record);
		if (!sourceProbe.exists) {
			throw missingDiskError(name, record);
		}
		if (!sourceProbe.valid) {
			throw corruptDiskError(name, record);
		}
		await checkOpfsUsable(name);
		const diskId = recordDiskId(record);
		const action = `cannot migrate storage "${name}" to OPFS`;
		const store = new IdbStore(diskId);
		let storeClosed = false;
		const closeStore = async (): Promise<void> => {
			if (storeClosed) {
				return;
			}
			storeClosed = true;
			await store.close().catch(() => undefined);
		};
		let sourceSize = 0;
		let sourceUid: string | undefined;
		let sourceGen = 0;
		let total = 0;
		try {
			const meta = await store.meta();
			const match =
				meta.identity !== undefined && !meta.reset
					? identityPattern(diskId).exec(meta.identity)
					: null;
			if (meta.reset || !meta.initialized || meta.identity === undefined || match === null) {
				throw corruptDiskError(name, record);
			}
			sourceSize = Number(match[1]);
			if (!Number.isSafeInteger(sourceSize) || sourceSize <= 0 || sourceSize % 4096 !== 0) {
				throw corruptDiskError(name, record);
			}
			sourceUid = meta.uid;
			sourceGen = meta.gen;
			total = await store.count();
			const ends = new Map<number, number>();
			for (let from = 0; ; ) {
				const keys = await store.range(from, 8192, { keysOnly: true });
				if (keys.length === 0) {
					break;
				}
				let last = from - 1;
				for (const [block] of keys) {
					last = block;
					const start = block * 4096;
					const extent = Math.floor(start / OPFS_EXTENT);
					const end = start - extent * OPFS_EXTENT + 4096;
					if (end > (ends.get(extent) ?? 0)) {
						ends.set(extent, end);
					}
				}
				if (last < from) {
					break;
				}
				from = last + 1;
			}
			let need = 0;
			for (const end of ends.values()) {
				need += end;
			}
			await checkStorageQuota(need, action);
			reportProgress(progress, { name, done: 0, total });
			const blocks = async function* (): AsyncGenerator<readonly [number, Uint8Array]> {
				let from = 0;
				let done = 0;
				for (;;) {
					const rows = await store.range(from, MIGRATION_BATCH);
					if (rows.length === 0) {
						break;
					}
					let last = from - 1;
					const batch: Array<readonly [number, Uint8Array]> = [];
					for (const [index, data] of rows) {
						last = index;
						if (data.length === 0) {
							continue;
						}
						if (data.length !== 4096) {
							throw corruptDiskError(name, record);
						}
						if (isZeroBlock(data)) {
							continue;
						}
						batch.push([index, data]);
					}
					done += rows.length;
					reportProgress(progress, { name, done: Math.min(done, total), total });
					for (const entry of batch) {
						yield entry;
					}
					if (last < from) {
						break;
					}
					from = last + 1;
				}
			};
			let written: Awaited<ReturnType<typeof writeOpfsDisk>>;
			try {
				written = await writeOpfsDisk(diskId, {
					size: sourceSize,
					...(sourceUid !== undefined ? { uid: sourceUid } : {}),
					gen: sourceUid !== undefined ? sourceGen : 0,
					origin: "migrated",
					from: `IndexedDB ${diskDatabaseName(diskId)}`,
					blocks: blocks(),
				});
			} catch (error) {
				throw wrapStorage(error, action);
			}
			await closeStore();
			const migrated: WebStorageRecord = {
				version: RECORD_VERSION,
				name,
				base: record.base,
				template: record.template,
				createdAt: record.createdAt,
				backend: "opfs",
				diskName: record.diskName,
				diskVersion: record.diskVersion,
			};
			const key = recordKey(name);
			let oldRaw: string | null = null;
			try {
				oldRaw = localStorageOrThrow().getItem(key);
			} catch {
				// writeRecord below reports the actionable error.
			}
			try {
				writeRecord(migrated);
			} catch (error) {
				await cleanupOpfsQuietly(diskId);
				if (oldRaw !== null) {
					try {
						localStorageOrThrow().setItem(key, oldRaw);
					} catch {
						// Best-effort metadata restore.
					}
				}
				throw error;
			}
			await cleanupIdbQuietly(diskId);
			return {
				record: migrated,
				result: {
					name,
					from: "idb",
					to: "opfs",
					blocks: written.blocks,
					bytes: written.bytes,
					diskName: migrated.diskName,
					diskVersion: migrated.diskVersion,
					uid: written.uid,
					gen: written.gen,
				},
			};
		} finally {
			await closeStore();
		}
	};

	const storage: RuntimeStorage = {
		async inspect(name: string): Promise<StorageMetadata | undefined> {
			validateName(name);
			const record = readRecord(name);
			if (record === undefined) {
				const artifacts = await discoverArtifacts(name);
				const detail = artifactLabels(artifacts);
				if (detail.length > 0) {
					throw orphanDiskError(name, detail.join(", "));
				}
				return undefined;
			}
			const probe = await probeRecordDisk(record);
			if (!probe.exists) {
				throw missingDiskError(name, record);
			}
			if (probe.inUse === true) {
				return toMetadata(record);
			}
			if (!probe.valid) {
				throw corruptDiskError(name, record, probe.detail);
			}
			return toMetadata(record);
		},

		async open(
			name: string,
			create: StorageCreate,
			context?: RuntimeStorageOpenContext,
		): Promise<RuntimeStorageLease> {
			validateName(name);
			validateCreate(create);
			const lock = await acquireLock(name);
			try {
				let record = readRecord(name);
				if (record !== undefined) {
					if (record.base !== create.base) {
						throw storageError(
							`storage "${name}" belongs to ${record.template}, not ${create.template}`,
							record.template === "custom"
								? "Pass the same custom template again, or use another storage name."
								: `Boot with ${record.template}, or use another storage name.`,
						);
					}
					if (record.backend === "opfs") {
						assertOpfsAllowed(name, context);
						await checkOpfsUsable(name);
					} else if (migrateToOpfs) {
						if (context?.customNet === true) {
							throw unsupportedError(
								`cannot migrate storage "${name}" to OPFS on this boot: custom network backends/policies run on the inline transport`,
								'Boot without a custom net/policy (browser net "auto" is off), call migrateStorage() from a worker-capable boot, or use storageBackend: "idb" for network machines; the IndexedDB storage was left untouched.',
							);
						}
						const migrated = await migrateLocked(name, record, onMigrationProgress);
						record = migrated.record;
					} else {
						const probe = await probeRecordDisk(record);
						if (!probe.exists) {
							throw missingDiskError(name, record);
						}
						if (probe.inUse === true) {
							throw inUseError(name);
						}
						if (!probe.valid) {
							throw corruptDiskError(name, record, probe.detail);
						}
						return {
							disks: [dataDiskSpec(record)],
							info: toMetadata(record),
							release: () => lock.release(),
						};
					}
					if (record.backend === "opfs") {
						const probe = await probeRecordDisk(record);
						if (!probe.exists) {
							throw missingDiskError(name, record);
						}
						if (probe.inUse === true) {
							throw inUseError(name);
						}
						if (!probe.valid) {
							throw corruptDiskError(name, record, probe.detail);
						}
						return {
							disks: [dataDiskSpec(record)],
							info: toMetadata(record),
							release: () => lock.release(),
						};
					}
				}
				const artifacts = await discoverArtifacts(name);
				const existingDetail = artifactLabels(artifacts);
				if (existingDetail.length > 0) {
					throw orphanDiskError(name, existingDetail.join(", "));
				}
				if (defaultBackend === "opfs") {
					assertOpfsAllowed(name, context);
					await checkOpfsUsable(name);
				}
				const created: WebStorageRecord = {
					version: RECORD_VERSION,
					name,
					base: create.base,
					template: templateForBase(create.base),
					createdAt: new Date().toISOString(),
					backend: defaultBackend,
					diskName: diskNameFor(name),
					diskVersion: newDiskVersion(),
				};
				const diskId = recordDiskId(created);
				const pendingEntry: PendingWebStorage = { record: created };
				pending.set(diskId, pendingEntry);
				let released = false;
				return {
					disks: [dataDiskSpec(created)],
					info: toMetadata(created),
					async release(): Promise<void> {
						if (released) {
							return;
						}
						released = true;
						if (pending.get(diskId) === pendingEntry) {
							pending.delete(diskId);
						}
						await lock.release();
					},
				};
			} catch (error) {
				await lock.release();
				throw error;
			}
		},
	};

	const diskIdFromDisk = (disk: Record<string, unknown>): string | undefined => {
		if (disk.kind !== "data" || typeof disk.name !== "string") {
			return undefined;
		}
		const version = typeof disk.version === "string" ? disk.version : DISK_VERSION;
		return `${disk.name}-${version}`;
	};

	const pendingFor = (disks: readonly unknown[] | undefined): PendingWebStorage[] => {
		if (disks === undefined) {
			return [];
		}
		const seen = new Set<string>();
		const entries: PendingWebStorage[] = [];
		for (const disk of disks) {
			if (!isRecord(disk)) {
				continue;
			}
			const diskId = diskIdFromDisk(disk);
			if (diskId === undefined) {
				continue;
			}
			const entry = pending.get(diskId);
			if (entry !== undefined && !seen.has(diskId)) {
				seen.add(diskId);
				entries.push(entry);
			}
		}
		return entries;
	};

	const storageDisks = (disks: readonly unknown[] | undefined): StorageDiskRef[] => {
		if (disks === undefined) {
			return [];
		}
		const refs: StorageDiskRef[] = [];
		for (const disk of disks) {
			if (!isRecord(disk)) {
				continue;
			}
			const diskId = diskIdFromDisk(disk);
			if (diskId === undefined || typeof disk.name !== "string") {
				continue;
			}
			const storageName = storageNameFromDiskName(disk.name);
			if (storageName === undefined) {
				continue;
			}
			const entry = pending.get(diskId);
			refs.push({
				diskId,
				storageName,
				backend: disk.backend === "opfs" ? "opfs" : (entry?.record.backend ?? "idb"),
				...(entry !== undefined ? { pending: entry } : {}),
			});
		}
		return refs;
	};

	const commit = async (pendingEntry: PendingWebStorage): Promise<void> => {
		const { record } = pendingEntry;
		const diskId = recordDiskId(record);
		const probe = await probeRecordDisk(record);
		if (!probe.exists) {
			throw missingDiskError(record.name, record);
		}
		if (!probe.valid) {
			throw corruptDiskError(record.name, record, probe.detail);
		}
		writeRecord(record);
		if (pending.get(diskId) === pendingEntry) {
			pending.delete(diskId);
		}
	};

	const discard = async (entries: readonly PendingWebStorage[]): Promise<void> => {
		for (const entry of entries) {
			const diskId = recordDiskId(entry.record);
			if (pending.get(diskId) === entry) {
				pending.delete(diskId);
			}
			await cleanupRecordQuietly(entry.record);
		}
	};

	const lockNameFor = (name: string): string => `nocket:storage:${name}`;

	const isLocked = async (name: string): Promise<boolean> => {
		if (heldLocks.has(name)) {
			return true;
		}
		const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
		if (locks === undefined || typeof locks.query !== "function") {
			return false;
		}
		try {
			const snapshot = await locks.query();
			return (snapshot.held ?? []).some((lock) => lock.name === lockNameFor(name));
		} catch {
			return false;
		}
	};

	const list = async (): Promise<WebStorageInfo[]> => {
		const local = localStorageOrThrow();
		const names = new Set<string>();
		let keyCount = 0;
		try {
			keyCount = local.length;
		} catch (error) {
			throw wrapStorage(error, "cannot read localStorage");
		}
		for (let index = 0; index < keyCount; index++) {
			let key: string | null;
			try {
				key = local.key(index);
			} catch (error) {
				throw wrapStorage(error, "cannot read localStorage keys");
			}
			if (key?.startsWith(STORAGE_PREFIX)) {
				const candidate = key.slice(STORAGE_PREFIX.length);
				if (STORAGE_NAME.test(candidate)) {
					names.add(candidate);
				}
			}
		}
		const artifactMap = new Map<string, StorageArtifacts>();
		const addArtifact = (bucket: "idb" | "opfs", diskId: string): void => {
			const parsed = parseDiskId(diskId);
			if (parsed === undefined) {
				return;
			}
			names.add(parsed.storageName);
			let entry = artifactMap.get(parsed.storageName);
			if (entry === undefined) {
				entry = { idb: [], opfs: [] };
				artifactMap.set(parsed.storageName, entry);
			}
			entry[bucket].push(diskId);
		};
		for (const diskId of await listIdbDiskIds()) {
			addArtifact("idb", diskId);
		}
		for (const diskId of await listOpfsIdsSafe()) {
			addArtifact("opfs", diskId);
		}
		const results: WebStorageInfo[] = [];
		for (const name of [...names].sort((left, right) => left.localeCompare(right))) {
			let record: WebStorageRecord | undefined;
			let metadataError: MachineError | undefined;
			try {
				const raw = local.getItem(recordKey(name));
				if (raw !== null) {
					record = parseRecord(name, raw);
				}
			} catch (error) {
				metadataError =
					error instanceof MachineError
						? error
						: wrapStorage(error, `cannot read metadata for storage "${name}"`);
			}
			const artifacts = artifactMap.get(name) ?? { idb: [], opfs: [] };
			let status: WebStorageInfo["status"];
			let detail: string | undefined;
			let backend: WebStorageBackend | undefined;
			if (metadataError !== undefined) {
				status = "corrupt";
				detail = metadataError.message;
			} else if (record === undefined) {
				const labels = artifactLabels(artifacts);
				if (labels.length === 0) {
					continue;
				}
				status = "orphan";
				detail = `disk has no metadata (${labels.join(", ")})`;
				backend =
					artifacts.opfs.length > 0 && artifacts.idb.length === 0
						? "opfs"
						: artifacts.idb.length > 0 && artifacts.opfs.length === 0
							? "idb"
							: undefined;
			} else {
				backend = record.backend;
				let probe: DiskProbe | undefined;
				let probeError: MachineError | undefined;
				try {
					probe = await probeRecordDisk(record);
				} catch (error) {
					probeError =
						error instanceof MachineError
							? error
							: wrapStorage(error, `cannot inspect storage "${name}"`);
				}
				if (probeError !== undefined || probe === undefined) {
					status = "corrupt";
					detail = probeError?.message ?? "cannot inspect the storage disk";
				} else if (!probe.exists) {
					status = "missing-disk";
					detail = `metadata has no ${record.backend === "opfs" ? "OPFS" : "IndexedDB"} disk (${diskLabel(record).replace(/^(?:OPFS|IndexedDB) /, "")})`;
				} else if (probe.inUse === true) {
					status = "in-use";
					detail = "in use by another tab or machine";
				} else if (!probe.valid) {
					status = "corrupt";
					detail = `${record.backend === "opfs" ? "OPFS" : "IndexedDB"} disk data is corrupt (${diskLabel(record).replace(/^(?:OPFS|IndexedDB) /, "")})${probe.detail ? `: ${probe.detail}` : ""}`;
				} else if (await isLocked(name)) {
					status = "in-use";
					detail = "in use by another tab or machine";
				} else {
					status = "ready";
				}
			}
			results.push({
				name,
				status,
				...(backend !== undefined ? { backend } : {}),
				...(record !== undefined
					? { base: record.base, template: record.template, createdAt: record.createdAt }
					: {}),
				...(detail !== undefined ? { detail } : {}),
			});
		}
		return results;
	};

	const remove = async (name: string): Promise<StorageRemoveResult> => {
		validateName(name);
		const local = localStorageOrThrow();
		const lock = await acquireLock(name);
		try {
			const key = recordKey(name);
			let raw: string | null;
			try {
				raw = local.getItem(key);
			} catch (error) {
				throw wrapStorage(error, `cannot read metadata for storage "${name}"`);
			}
			let record: WebStorageRecord | undefined;
			if (raw !== null) {
				try {
					record = parseRecord(name, raw);
				} catch {
					// Corrupt/invalid metadata still gets removed below.
				}
			}
			const artifacts = await discoverArtifacts(name);
			const idbSet = new Set(artifacts.idb);
			const opfsSet = new Set(artifacts.opfs);
			if (record !== undefined) {
				const diskId = recordDiskId(record);
				if (record.backend === "opfs") {
					opfsSet.add(diskId);
				} else {
					idbSet.add(diskId);
				}
			}
			if (raw === null && idbSet.size === 0 && opfsSet.size === 0) {
				throw storageError(
					`storage "${name}" does not exist`,
					"Pass a storage name returned by listStorages().",
				);
			}
			const removed: string[] = [];
			for (const diskId of [...idbSet].sort((left, right) => left.localeCompare(right))) {
				await deleteDiskDatabaseRequired(diskId);
				removed.push(diskDatabaseName(diskId));
			}
			for (const diskId of [...opfsSet].sort((left, right) => left.localeCompare(right))) {
				let existed: boolean;
				try {
					existed = await removeOpfsDiskDirectory(diskId);
				} catch (error) {
					if (isInUseDomError(error) || error instanceof DiskInUseError) {
						throw storageError(
							`cannot remove OPFS disk ${diskId}: it is open in another tab or worker`,
							"Close other tabs that still use this storage, then try again.",
							error,
						);
					}
					if (error instanceof OpfsUnavailableError || !(await opfsAvailable())) {
						throw unsupportedError(
							`cannot remove OPFS disk ${diskId}: OPFS is not available in this browser context`,
							'Use a secure context with OPFS support, clear this origin\'s site data from the browser, or use storageBackend: "idb" for new storages.',
							error,
						);
					}
					throw wrapStorage(error, `cannot remove OPFS disk ${diskId}`);
				}
				if (existed) {
					removed.push(`kwdisk/${diskId}`);
				}
			}
			if (raw !== null) {
				try {
					local.removeItem(key);
				} catch (error) {
					throw wrapStorage(error, `cannot remove metadata for storage "${name}"`);
				}
				removed.push(key);
			}
			removed.sort();
			return { name, removed };
		} catch (error) {
			if (error instanceof MachineError) {
				throw error;
			}
			throw wrapStorage(error, `cannot remove storage "${name}"`);
		} finally {
			await lock.release();
		}
	};

	const exportArchive = async (name: string): Promise<Blob> => {
		validateName(name);
		const lock = await acquireLock(name);
		try {
			const record = readRecord(name);
			if (record === undefined) {
				const artifacts = await discoverArtifacts(name);
				const detail = artifactLabels(artifacts);
				if (detail.length > 0) {
					throw orphanDiskError(name, detail.join(", "));
				}
				throw storageError(
					`storage "${name}" does not exist`,
					"Pass a storage name returned by listStorages().",
				);
			}
			const probe = await probeRecordDisk(record);
			if (!probe.exists) {
				throw missingDiskError(name, record);
			}
			if (probe.inUse === true) {
				throw inUseError(name);
			}
			if (!probe.valid) {
				throw corruptDiskError(name, record, probe.detail);
			}
			const diskId = recordDiskId(record);
			let size: number;
			const blocks: Array<[number, Uint8Array]> = [];
			if (record.backend === "opfs") {
				if (probe.size === undefined) {
					throw corruptDiskError(name, record, "missing disk size");
				}
				size = probe.size;
				try {
					await readOpfsBlocks(diskId, size, (index, data) => {
						blocks.push([index, data]);
					});
				} catch (error) {
					if (error instanceof OpfsNotFoundError) {
						throw missingDiskError(name, record);
					}
					if (error instanceof OpfsFormatError) {
						throw corruptDiskError(name, record, errorSummary(error));
					}
					throw error;
				}
			} else {
				const store = new IdbStore(diskId);
				try {
					const meta = await store.meta();
					const match =
						meta.identity !== undefined && !meta.reset
							? identityPattern(diskId).exec(meta.identity)
							: null;
					if (meta.reset || !meta.initialized || meta.identity === undefined || match === null) {
						throw corruptDiskError(name, record);
					}
					size = Number(match[1]);
					let from = 0;
					const batch = 512;
					for (;;) {
						const rows = await store.range(from, batch);
						if (rows.length === 0) {
							break;
						}
						let last = from - 1;
						for (const [index, data] of rows) {
							last = index;
							if (data.length === 0) {
								continue;
							}
							if (data.length !== 4096) {
								throw corruptDiskError(name, record);
							}
							if (isZeroBlock(data)) {
								continue;
							}
							blocks.push([index, data]);
						}
						if (last < from) {
							break;
						}
						from = last + 1;
					}
				} finally {
					await store.close().catch(() => undefined);
				}
			}
			const built = await buildStorageArchive({
				name: record.name,
				base: record.base,
				template: record.template,
				createdAt: record.createdAt,
				engineVersion: enginePackageJson.version,
				size,
				blocks,
			});
			return built.blob;
		} catch (error) {
			if (error instanceof MachineError) {
				throw error;
			}
			throw wrapStorage(error, `cannot export storage "${name}"`);
		} finally {
			await lock.release();
		}
	};

	const importArchive = async (
		archive: Blob | ArrayBuffer | Uint8Array,
		options: WebStorageImportOptions = {},
	): Promise<WebStorageImportResult> => {
		const parsed = await readStorageArchive(archive);
		const header = parsed.header;
		const targetName = options.name ?? header.name;
		validateName(targetName);
		const force = options.force === true;
		const backend = validateBackend(options.backend ?? defaultBackend, "import backend");
		const local = localStorageOrThrow();
		if (backend === "idb") {
			indexedDbOrThrow();
		} else {
			await checkOpfsUsable(targetName);
		}
		const lock = await acquireLock(targetName);
		const action = `cannot import storage "${targetName}"`;
		let staged: { backend: WebStorageBackend; diskId: string } | undefined;
		let metadataWritten = false;
		let oldRaw: string | null = null;
		try {
			const key = recordKey(targetName);
			try {
				oldRaw = local.getItem(key);
			} catch (error) {
				throw wrapStorage(error, `cannot read metadata for storage "${targetName}"`);
			}
			let oldRecord: WebStorageRecord | undefined;
			if (oldRaw !== null) {
				try {
					oldRecord = parseRecord(targetName, oldRaw);
				} catch {
					// Existing corrupt metadata still counts as an existing storage for force.
				}
			}
			const artifacts = await discoverArtifacts(targetName);
			const oldIdb = new Set(artifacts.idb);
			const oldOpfs = new Set(artifacts.opfs);
			if (oldRecord !== undefined) {
				if (oldRecord.backend === "opfs") {
					oldOpfs.add(recordDiskId(oldRecord));
				} else {
					oldIdb.add(recordDiskId(oldRecord));
				}
			}
			const existing = oldRaw !== null || oldIdb.size > 0 || oldOpfs.size > 0;
			if (existing && !force) {
				throw storageError(
					`storage "${targetName}" already exists`,
					'Pass { name: "<other-name>" } to import under a different name, or { force: true } to replace it.',
				);
			}
			const record: WebStorageRecord = {
				version: RECORD_VERSION,
				name: targetName,
				base: header.base,
				template: header.template,
				createdAt: header.createdAt,
				backend,
				diskName: diskNameFor(targetName),
				diskVersion: newDiskVersion(),
			};
			const diskId = recordDiskId(record);
			staged = { backend, diskId };
			try {
				if (backend === "opfs") {
					const entries = [...parsed.blocks.entries()]
						.filter(([, data]) => data.length > 0 && !isZeroBlock(data))
						.sort((left, right) => left[0] - right[0]);
					const need = opfsExtentEnds(entries);
					await checkStorageQuota(need, `${action} into OPFS`);
					await writeOpfsDisk(diskId, {
						size: header.disk.size,
						origin: "imported",
						blocks: entries,
					});
				} else {
					const store = new IdbStore(diskId);
					try {
						await store.meta();
						const entries: Array<[number, Uint8Array]> = [];
						for (const [index, data] of parsed.blocks) {
							if (data.length === 0 || isZeroBlock(data)) {
								continue;
							}
							entries.push([index, data]);
						}
						entries.sort((left, right) => left[0] - right[0]);
						await store.seed(entries, `${diskId} size=${header.disk.size} bs=4096`);
					} finally {
						await store.close().catch(() => undefined);
					}
				}
				writeRecord(record);
				metadataWritten = true;
			} catch (error) {
				if (backend === "opfs") {
					await cleanupOpfsQuietly(diskId);
				} else {
					await cleanupIdbQuietly(diskId);
				}
				staged = undefined;
				if (oldRaw !== null) {
					try {
						local.setItem(key, oldRaw);
					} catch {
						// Best-effort metadata restore.
					}
				}
				if (error instanceof MachineError) {
					throw error;
				}
				if (isQuotaError(error)) {
					throw quotaStorageError(action, error);
				}
				throw wrapStorage(error, action);
			}
			// The new metadata is committed; clean up the replaced storage and any
			// stale artifacts for this name best-effort.
			for (const oldId of oldIdb) {
				if (oldId !== diskId) {
					await cleanupIdbQuietly(oldId);
				}
			}
			for (const oldId of oldOpfs) {
				if (oldId !== diskId) {
					await cleanupOpfsQuietly(oldId);
				}
			}
			return {
				name: targetName,
				base: header.base,
				template: header.template,
				createdAt: header.createdAt,
				replaced: existing,
				archiveBytes: parsed.archiveBytes,
				bodyBytes: parsed.bodyBytes,
				diskSize: header.disk.size,
				blocks: header.disk.blocks,
				backend,
			};
		} catch (error) {
			if (!metadataWritten && staged !== undefined) {
				if (staged.backend === "opfs") {
					await cleanupOpfsQuietly(staged.diskId);
				} else {
					await cleanupIdbQuietly(staged.diskId);
				}
				if (oldRaw !== null) {
					try {
						local.setItem(recordKey(targetName), oldRaw);
					} catch {
						// Best-effort metadata restore.
					}
				}
			}
			if (error instanceof MachineError) {
				throw error;
			}
			throw wrapStorage(error, action);
		} finally {
			await lock.release();
		}
	};

	const migrate = async (
		name: string,
		migrateOptions: WebStorageMigrationOptions = {},
	): Promise<WebStorageMigrationResult> => {
		validateName(name);
		if (
			migrateOptions.onProgress !== undefined &&
			typeof migrateOptions.onProgress !== "function"
		) {
			throw optionError("onProgress must be a function");
		}
		const lock = await acquireLock(name);
		try {
			const record = readRecord(name);
			if (record === undefined) {
				const artifacts = await discoverArtifacts(name);
				const detail = artifactLabels(artifacts);
				if (detail.length > 0) {
					throw orphanDiskError(name, detail.join(", "));
				}
				throw storageError(
					`storage "${name}" does not exist`,
					"Pass a storage name returned by listStorages().",
				);
			}
			const callback = migrateOptions.onProgress ?? onMigrationProgress;
			const migrated = await migrateLocked(name, record, callback);
			return migrated.result;
		} catch (error) {
			if (error instanceof MachineError) {
				throw error;
			}
			throw wrapStorage(error, `cannot migrate storage "${name}" to OPFS`);
		} finally {
			await lock.release();
		}
	};

	return {
		storage,
		backend: defaultBackend,
		pendingFor,
		storageDisks,
		commit,
		discard,
		list,
		remove,
		exportArchive,
		importArchive,
		migrate,
	};
}
