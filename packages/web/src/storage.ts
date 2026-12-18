/**
 * Browser persistent storage for `@nocket/web`.
 *
 * A named storage is an engine data disk kept in IndexedDB (`{ kind: "data",
 * template: "bundled", backend: "idb" }`). Metadata lives in localStorage and
 * an exclusive Web Lock (plus an in-realm set for same-tab opens) keeps two
 * machines from opening one storage at once. New storage metadata is committed
 * only after the kernel booted and the IndexedDB disk was initialized, so a
 * failed boot never leaves a dangling storage behind.
 */

import type {
	OfficialTemplateName,
	RuntimeStorage,
	RuntimeStorageLease,
	StorageCreate,
	StorageMetadata,
	TemplateBase,
} from "@nocket/core";
import { MachineError } from "@nocket/core";
import type { DiskSpec } from "unkernel";

const STORAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const BASES: readonly TemplateBase[] = ["base", "alpine", "custom"];
const STORAGE_PREFIX = "nocket:storage:";
/** Prefix of engine data disk store names owned by Nocket storages. */
const STORE_PREFIX = "nocket.";
/** IndexedDB data disk format version (engine `kwdisk:<name>-<version>`). */
const DISK_VERSION = "v1";
const RECORD_VERSION = 1;
const DISK_DELETE_TIMEOUT_MS = 2000;

export interface PendingWebStorage {
	readonly storeName: string;
	readonly storageName: string;
	readonly record: WebStorageRecord;
}

export interface StorageDiskRef {
	readonly storeName: string;
	readonly storageName: string;
	readonly pending?: PendingWebStorage;
}

export interface WebStorageController {
	readonly storage: RuntimeStorage;
	/** New storages opened by a boot that have not been committed yet. */
	pendingFor(disks: readonly unknown[] | undefined): PendingWebStorage[];
	/** Nocket data disks present in a createKernel call. */
	storageDisks(disks: readonly unknown[] | undefined): StorageDiskRef[];
	/** Verify the booted disk and write metadata for a newly created storage. */
	commit(pending: PendingWebStorage): Promise<void>;
	/** Best-effort cleanup of databases created by failed boots. */
	discard(pending: readonly PendingWebStorage[]): Promise<void>;
}

export interface WebStorageRecord {
	version: 1;
	name: string;
	base: TemplateBase;
	template: OfficialTemplateName | "custom";
	createdAt: string;
}

interface HeldWebLock {
	release(): Promise<void>;
}

type DiskProbe = { exists: false } | { exists: true; valid: boolean };

function optionError(message: string, hint?: string): MachineError {
	return new MachineError("E_OPTION", message, hint === undefined ? {} : { hint });
}

function storageError(message: string, hint: string, cause?: unknown): MachineError {
	return new MachineError("E_STORAGE", message, {
		hint,
		...(cause !== undefined ? { cause } : {}),
	});
}

function wrapStorage(error: unknown, message: string): MachineError {
	if (error instanceof MachineError) {
		return error;
	}
	return storageError(
		`${message}: ${error instanceof Error ? error.message : String(error)}`,
		"Check that the browser allows site storage (IndexedDB and localStorage) for this origin and that saved data is compatible.",
		error,
	);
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

function storeNameFor(name: string): string {
	return `${STORE_PREFIX}${name}`;
}

function storageNameFromStore(storeName: string): string | undefined {
	if (!storeName.startsWith(STORE_PREFIX)) {
		return undefined;
	}
	const name = storeName.slice(STORE_PREFIX.length);
	return name.length > 0 ? name : undefined;
}

function diskDatabaseName(storeName: string): string {
	return `kwdisk:${storeName}-${DISK_VERSION}`;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function identityPattern(storeName: string): RegExp {
	return new RegExp(`^${escapeRegExp(storeName)}-${DISK_VERSION} size=(\\d+) bs=4096$`);
}

function dataDiskSpec(name: string): DiskSpec {
	return {
		kind: "data",
		template: "bundled",
		name: storeNameFor(name),
		version: DISK_VERSION,
	};
}

function toMetadata(record: WebStorageRecord): StorageMetadata {
	return { name: record.name, base: record.base, template: record.template };
}

function corruptMetadataError(name: string, cause?: unknown): MachineError {
	return storageError(
		`metadata for storage "${name}" is corrupt (localStorage ${recordKey(name)})`,
		"Remove the localStorage key and the storage's IndexedDB data to start over, or use another storage name.",
		cause,
	);
}

function invalidMetadataError(name: string): MachineError {
	return storageError(
		`metadata for storage "${name}" is invalid (localStorage ${recordKey(name)})`,
		"Remove the localStorage key and the storage's IndexedDB data to start over, or use another storage name.",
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
	const valid =
		parsed.version === RECORD_VERSION &&
		parsed.name === name &&
		typeof parsed.base === "string" &&
		BASES.includes(base) &&
		parsed.template === templateForBase(base) &&
		typeof parsed.createdAt === "string" &&
		!Number.isNaN(Date.parse(parsed.createdAt));
	if (!valid) {
		throw invalidMetadataError(name);
	}
	return {
		version: RECORD_VERSION,
		name,
		base,
		template: templateForBase(base),
		createdAt: parsed.createdAt as string,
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
 * Inspect the engine's IndexedDB data disk without creating it: open the
 * existing database at version 1, or abort a new-database upgrade to detect
 * that it is missing.
 */
function probeDataDisk(storeName: string): Promise<DiskProbe> {
	let idb: IDBFactory;
	try {
		idb = indexedDbOrThrow();
	} catch (error) {
		return Promise.reject(error);
	}
	const dbName = diskDatabaseName(storeName);
	const expectedIdentity = identityPattern(storeName);
	return new Promise<DiskProbe>((resolve, reject) => {
		let creating = false;
		let request: IDBOpenDBRequest;
		try {
			request = idb.open(dbName, 1);
		} catch (error) {
			reject(wrapStorage(error, `cannot read storage "${storeName}"`));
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
			reject(wrapStorage(request.error, `cannot read storage "${storeName}"`));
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
					const valid =
						initialized && typeof identity === "string" && expectedIdentity.test(identity);
					resolve({ exists: true, valid });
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

function deleteDiskDatabase(storeName: string): Promise<void> {
	let idb: IDBFactory;
	try {
		idb = indexedDbOrThrow();
	} catch {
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
			const request = idb.deleteDatabase(diskDatabaseName(storeName));
			request.onsuccess = finish;
			request.onerror = finish;
			request.onblocked = finish;
		} catch {
			finish();
		}
	});
}

export function createWebStorage(): WebStorageController {
	const pending = new Map<string, PendingWebStorage>();
	const heldLocks = new Set<string>();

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

	const missingDiskError = (name: string, storeName: string): MachineError =>
		storageError(
			`storage "${name}" is missing its disk (IndexedDB ${diskDatabaseName(storeName)})`,
			"Remove the storage metadata, or use another storage name.",
		);

	const corruptDiskError = (name: string, storeName: string): MachineError =>
		storageError(
			`storage "${name}" has corrupt disk data (IndexedDB ${diskDatabaseName(storeName)})`,
			"Remove the browser data for this storage, or use another storage name.",
		);

	const orphanDiskError = (name: string, storeName: string): MachineError =>
		storageError(
			`storage "${name}" has a disk but no metadata (IndexedDB ${diskDatabaseName(storeName)})`,
			"Remove the browser data for this storage, or use another storage name.",
		);

	const storage: RuntimeStorage = {
		async inspect(name: string): Promise<StorageMetadata | undefined> {
			validateName(name);
			const record = readRecord(name);
			const storeName = storeNameFor(name);
			const probe = await probeDataDisk(storeName);
			if (record === undefined) {
				if (probe.exists) {
					throw orphanDiskError(name, storeName);
				}
				return undefined;
			}
			if (!probe.exists) {
				throw missingDiskError(name, storeName);
			}
			if (!probe.valid) {
				throw corruptDiskError(name, storeName);
			}
			return toMetadata(record);
		},

		async open(name: string, create: StorageCreate): Promise<RuntimeStorageLease> {
			validateName(name);
			validateCreate(create);
			const lock = await acquireLock(name);
			try {
				const record = readRecord(name);
				const storeName = storeNameFor(name);
				if (record !== undefined) {
					if (record.base !== create.base) {
						throw storageError(
							`storage "${name}" belongs to ${record.template}, not ${create.template}`,
							record.template === "custom"
								? "Pass the same custom template again, or use another storage name."
								: `Boot with ${record.template}, or use another storage name.`,
						);
					}
					const probe = await probeDataDisk(storeName);
					if (!probe.exists) {
						throw missingDiskError(name, storeName);
					}
					if (!probe.valid) {
						throw corruptDiskError(name, storeName);
					}
					return {
						disks: [dataDiskSpec(name)],
						info: toMetadata(record),
						release: () => lock.release(),
					};
				}
				const probe = await probeDataDisk(storeName);
				if (probe.exists) {
					throw orphanDiskError(name, storeName);
				}
				const created: WebStorageRecord = {
					version: RECORD_VERSION,
					name,
					base: create.base,
					template: templateForBase(create.base),
					createdAt: new Date().toISOString(),
				};
				const pendingEntry: PendingWebStorage = { storeName, storageName: name, record: created };
				pending.set(storeName, pendingEntry);
				let released = false;
				return {
					disks: [dataDiskSpec(name)],
					info: toMetadata(created),
					async release(): Promise<void> {
						if (released) {
							return;
						}
						released = true;
						if (pending.get(storeName) === pendingEntry) {
							pending.delete(storeName);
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

	const pendingFor = (disks: readonly unknown[] | undefined): PendingWebStorage[] => {
		if (disks === undefined) {
			return [];
		}
		const seen = new Set<string>();
		const entries: PendingWebStorage[] = [];
		for (const disk of disks) {
			if (!isRecord(disk) || disk.kind !== "data" || typeof disk.name !== "string") {
				continue;
			}
			const entry = pending.get(disk.name);
			if (entry !== undefined && !seen.has(entry.storeName)) {
				seen.add(entry.storeName);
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
			if (!isRecord(disk) || disk.kind !== "data" || typeof disk.name !== "string") {
				continue;
			}
			const storageName = storageNameFromStore(disk.name);
			if (storageName === undefined) {
				continue;
			}
			const entry = pending.get(disk.name);
			refs.push({
				storeName: disk.name,
				storageName,
				...(entry !== undefined ? { pending: entry } : {}),
			});
		}
		return refs;
	};

	const commit = async (entry: PendingWebStorage): Promise<void> => {
		const probe = await probeDataDisk(entry.storeName);
		if (!probe.exists) {
			throw missingDiskError(entry.storageName, entry.storeName);
		}
		if (!probe.valid) {
			throw corruptDiskError(entry.storageName, entry.storeName);
		}
		writeRecord(entry.record);
		if (pending.get(entry.storeName) === entry) {
			pending.delete(entry.storeName);
		}
	};

	const discard = async (entries: readonly PendingWebStorage[]): Promise<void> => {
		for (const entry of entries) {
			if (pending.get(entry.storeName) === entry) {
				pending.delete(entry.storeName);
			}
			await deleteDiskDatabase(entry.storeName);
		}
	};

	return { storage, pendingFor, storageDisks, commit, discard };
}
