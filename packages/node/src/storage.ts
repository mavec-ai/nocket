/**
 * Node persistent storage: data disks, metadata, exclusive locks and backup
 * archives (list / remove / export / import). Shared by the runtime factory,
 * the CLI `nocket storage` commands and any SDK caller.
 */
import { randomUUID } from "node:crypto";
import {
	link,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type {
	OfficialTemplateName,
	RuntimeStorage,
	RuntimeStorageLease,
	StorageCreate,
	StorageImportOptions,
	StorageImportResult,
	StorageInfo,
	StorageMetadata,
	StorageRemoveResult,
	StorageStatus,
	TemplateBase,
} from "@nocket/core";
import { MachineError, STORAGE_NAME_PATTERN } from "@nocket/core";
import {
	bundledBoot,
	bundledKernelUrl,
	createImageFromKwsparse,
	loadKernelModule,
} from "unkernel/node";
import enginePackageJson from "unkernel/package.json" with { type: "json" };
import { exists, isRecord, optionError, storageError, wrapStorage } from "./errors.ts";
import {
	extractStorageArchive,
	readStorageArchiveHeader,
	writeStorageArchive,
} from "./storage-archive.ts";

const STORAGE_VERSION = 1;
const BASES: readonly TemplateBase[] = ["base", "alpine", "custom"];

export interface StorageExportResult {
	readonly name: string;
	readonly path: string;
	readonly bytes: number;
	readonly bodyBytes: number;
	readonly diskSize: number;
	readonly blocks: number;
	readonly sha256: string;
}

export type {
	StorageImportOptions,
	StorageImportResult,
	StorageInfo,
	StorageRemoveResult,
	StorageStatus,
};

export interface NodeStorageController {
	readonly storage: RuntimeStorage;
	list(): Promise<StorageInfo[]>;
	remove(name: string): Promise<StorageRemoveResult>;
	exportArchive(name: string, destination: string): Promise<StorageExportResult>;
	importArchive(source: string, options?: StorageImportOptions): Promise<StorageImportResult>;
}

interface StorageRecord {
	version: 1;
	name: string;
	base: TemplateBase;
	template: OfficialTemplateName | "custom";
	createdAt: string;
}

function toMetadata(record: StorageRecord): StorageMetadata {
	return { name: record.name, base: record.base, template: record.template };
}

/** The template a storage base belongs to. */
function templateForBase(base: TemplateBase): OfficialTemplateName | "custom" {
	if (base === "base") {
		return "@nocket/base";
	}
	if (base === "alpine") {
		return "@nocket/alpine";
	}
	return "custom";
}

function validateStorageNameArg(name: string): void {
	if (typeof name !== "string" || !STORAGE_NAME_PATTERN.test(name)) {
		throw optionError(
			`invalid storage name: ${JSON.stringify(name)}`,
			"Use 1–64 characters from letters, digits, dot, underscore or hyphen, starting with a letter or digit.",
		);
	}
}

async function readStorageRecord(
	name: string,
	metaPath: string,
): Promise<StorageRecord | undefined> {
	let text: string;
	try {
		text = await readFile(metaPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw wrapStorage(error, `cannot read metadata for storage "${name}"`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw storageError(
			`metadata for storage "${name}" is corrupt (${metaPath})`,
			"Remove the metadata file and the disk image to start over, or use another storage name.",
			error,
		);
	}
	if (!isRecord(parsed)) {
		throw storageError(
			`metadata for storage "${name}" is corrupt (${metaPath})`,
			"Remove the metadata file and the disk image to start over, or use another storage name.",
		);
	}
	const base = parsed.base as TemplateBase;
	const valid =
		parsed.version === STORAGE_VERSION &&
		parsed.name === name &&
		typeof parsed.base === "string" &&
		BASES.includes(base) &&
		parsed.template === templateForBase(base) &&
		typeof parsed.createdAt === "string" &&
		!Number.isNaN(Date.parse(parsed.createdAt));
	if (!valid) {
		throw storageError(
			`metadata for storage "${name}" is invalid (${metaPath})`,
			"Remove the metadata file and the disk image to start over, or use another storage name.",
		);
	}
	return {
		version: STORAGE_VERSION,
		name,
		base,
		template: templateForBase(base),
		createdAt: parsed.createdAt as string,
	};
}

async function writeStorageRecord(metaPath: string, record: StorageRecord): Promise<void> {
	const temp = `${metaPath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
		await rename(temp, metaPath);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => undefined);
		throw error;
	}
}

function processAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);

/**
 * Create `path` with complete content in one atomic step: write a unique temp
 * file, then hard-link it into place (`link` fails with EEXIST if the target
 * exists). Readers never observe an empty or half-written lock/metadata file,
 * which `open("wx")` followed by `writeFile` cannot guarantee. Filesystems
 * without hard links fall back to plain `open("wx")`; lock readers wait a short
 * grace period before treating an empty/unparseable file as stale.
 */
async function createExclusiveFile(path: string, content: string): Promise<boolean> {
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(temp, content, { mode: 0o600, flag: "wx" });
	try {
		await link(temp, path);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EEXIST") {
			return false;
		}
		if (code === undefined || !LINK_UNSUPPORTED.has(code)) {
			throw error;
		}
		try {
			const handle = await open(path, "wx", 0o600);
			try {
				await handle.writeFile(content);
			} finally {
				await handle.close();
			}
			// Without hard links there is an instant where the file exists empty.
			// A concurrent opener that treated it as stale could have removed it
			// (or replaced it); claim success only if the path still holds our file.
			try {
				return (await readFile(path, "utf8")) === content;
			} catch {
				return false;
			}
		} catch (fallbackError) {
			if ((fallbackError as NodeJS.ErrnoException).code === "EEXIST") {
				return false;
			}
			throw fallbackError;
		}
	} finally {
		await rm(temp, { force: true }).catch(() => undefined);
	}
}

interface HeldLock {
	release(): Promise<void>;
}

interface LockSnapshot {
	raw: string;
	token?: string;
	pid?: number;
}

function parseLockContent(raw: string): { pid?: number; token?: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {};
	}
	if (!isRecord(parsed)) {
		return {};
	}
	const pid =
		typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
			? parsed.pid
			: undefined;
	const token = typeof parsed.token === "string" ? parsed.token : undefined;
	return { ...(pid !== undefined ? { pid } : {}), ...(token !== undefined ? { token } : {}) };
}

async function readLock(lockPath: string, label: string): Promise<LockSnapshot | undefined> {
	let raw: string;
	try {
		raw = await readFile(lockPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw wrapStorage(error, `cannot read ${label}`);
	}
	return { raw, ...parseLockContent(raw) };
}

/**
 * Read a lock file, giving an in-progress fallback creation (open "wx" then
 * write) a short grace period before treating empty/unparseable content as
 * stale. Hard-link creation never exposes partial content.
 */
async function readLockSettled(lockPath: string, label: string): Promise<LockSnapshot | undefined> {
	let state = await readLock(lockPath, label);
	for (let attempt = 0; state !== undefined && state.pid === undefined && attempt < 5; attempt++) {
		await sleep(10);
		state = await readLock(lockPath, label);
	}
	return state;
}

function lockIsLive(state: LockSnapshot): state is LockSnapshot & { pid: number } {
	return state.pid !== undefined && processAlive(state.pid);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** A held lock file: release removes it only if it still carries our token. */
function createLockLease(lockPath: string, token: string, label: string): HeldLock {
	let released = false;
	return {
		async release(): Promise<void> {
			if (released) {
				return;
			}
			released = true;
			try {
				const current = await readLock(lockPath, label);
				if (current?.token === token) {
					await rm(lockPath, { force: true });
				}
			} catch {
				// Already gone or replaced: nothing to release.
			}
		},
	};
}

/**
 * Put a captured file back at `path` if that path is free. Uses a hard link
 * when the filesystem supports it and otherwise recreates the file exclusively
 * from its captured content. Returns false when the path is occupied or the
 * content could not be restored (the caller keeps the tomb in that case).
 */
async function restoreCapturedFile(
	tomb: string,
	path: string,
	captured: string | undefined,
): Promise<boolean> {
	if (captured === undefined) {
		return false;
	}
	try {
		await link(tomb, path);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EEXIST") {
			return false;
		}
		if (code === undefined || !LINK_UNSUPPORTED.has(code)) {
			return false;
		}
	}
	try {
		return await createExclusiveFile(path, captured);
	} catch {
		return false;
	}
}

/**
 * Remove a stale lock/claim file without ever deleting a fresh one: rename it
 * aside atomically, verify the captured file is still the stale content we
 * inspected, and put it back if another process replaced it in between. If
 * putting it back fails because a third file already took the path, keep the
 * tomb file instead of deleting a potentially live lock.
 */
async function removeStaleFile(path: string, expectedRaw: string): Promise<void> {
	const tomb = `${path}.${process.pid}.${randomUUID()}.stale`;
	try {
		await rename(path, tomb);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return;
		}
		throw error;
	}
	let captured: string | undefined;
	try {
		captured = await readFile(tomb, "utf8");
	} catch {
		captured = undefined;
	}
	if (captured === expectedRaw) {
		await rm(tomb, { force: true }).catch(() => undefined);
		return;
	}
	if (await restoreCapturedFile(tomb, path, captured)) {
		await rm(tomb, { force: true }).catch(() => undefined);
	}
	// Otherwise the path is occupied by another file; leave the tomb untouched.
}

const RECLAIM_WAIT_MS = 5000;

interface ReclaimClaim extends HeldLock {
	/** Whether the claim file still carries our token (it may have been stolen). */
	held(): Promise<boolean>;
}

/**
 * Serialize stale-lock reclamation. An existing claim held by a live process
 * is waited for; a claim left by a dead process (or unreadable content) is
 * removed with `removeStaleFile`, so at most one live reclaimer exists.
 */
async function acquireReclaimClaim(
	claimPath: string,
	label: string,
	deadline: number,
): Promise<ReclaimClaim | undefined> {
	const token = randomUUID();
	const content = JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() });
	for (;;) {
		if (Date.now() >= deadline) {
			return undefined;
		}
		if (await createExclusiveFile(claimPath, content)) {
			const lease = createLockLease(claimPath, token, label);
			return {
				release: () => lease.release(),
				async held(): Promise<boolean> {
					const current = await readLockSettled(claimPath, label);
					return current?.token === token;
				},
			};
		}
		const state = await readLockSettled(claimPath, label);
		if (state === undefined) {
			continue;
		}
		if (lockIsLive(state)) {
			if (Date.now() >= deadline) {
				return undefined;
			}
			await sleep(15);
			continue;
		}
		await removeStaleFile(claimPath, state.raw);
	}
}

/**
 * Per-storage exclusive lock: a lock file created atomically with its complete
 * content ({ pid, token, createdAt }). A live owner (including another Machine
 * in this very process) causes an `E_STORAGE` error. A lock left behind by a
 * dead process (or unreadable content) is reclaimed under a short-lived claim:
 * the stale lock is renamed aside and verified before a new lock is created, so
 * concurrent reclaimers cannot both take the storage or delete a fresh lock.
 */
async function acquireStorageLock(dir: string, name: string): Promise<HeldLock> {
	const lockPath = join(dir, `${name}.lock`);
	const claimPath = join(dir, `.${name}.lock.claim`);
	const label = `the lock for storage "${name}"`;
	const token = randomUUID();
	const content = JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() });
	const deadline = Date.now() + RECLAIM_WAIT_MS;
	const inUse = (pid: number): MachineError =>
		storageError(
			`storage "${name}" is in use by process ${pid}`,
			"Wait for the other nocket process to finish, or use another storage name.",
		);
	const busy = (): MachineError =>
		storageError(
			`storage "${name}" is busy while another process reclaims its lock`,
			"Try again in a moment, or use another storage name.",
		);
	const newLease = (): HeldLock => createLockLease(lockPath, token, label);

	for (let attempt = 0; attempt < 16; attempt++) {
		try {
			if (await createExclusiveFile(lockPath, content)) {
				return newLease();
			}
		} catch (error) {
			throw wrapStorage(error, `cannot lock storage "${name}"`);
		}

		const state = await readLockSettled(lockPath, label);
		if (state === undefined) {
			continue;
		}
		if (lockIsLive(state)) {
			throw inUse(state.pid);
		}

		let claim: ReclaimClaim | undefined;
		try {
			claim = await acquireReclaimClaim(claimPath, label, deadline);
		} catch (error) {
			throw wrapStorage(error, `cannot lock storage "${name}"`);
		}
		if (claim === undefined) {
			const latest = await readLockSettled(lockPath, label);
			if (latest !== undefined && lockIsLive(latest)) {
				throw inUse(latest.pid);
			}
			throw busy();
		}
		try {
			// Re-check the claim before every destructive step: a claim file can
			// be replaced if another reclaimer raced us. Our release() only
			// removes the claim when it still carries our token.
			if (!(await claim.held())) {
				continue;
			}
			const current = await readLockSettled(lockPath, label);
			if (current === undefined) {
				try {
					if (await createExclusiveFile(lockPath, content)) {
						return newLease();
					}
				} catch (error) {
					throw wrapStorage(error, `cannot lock storage "${name}"`);
				}
				continue;
			}
			if (lockIsLive(current)) {
				throw inUse(current.pid);
			}

			// Reclaim the stale lock atomically: rename it aside, then verify that
			// the captured file still has the stale content we inspected. A fresh
			// lock that replaced it in between is restored, never deleted.
			const tomb = `${lockPath}.${process.pid}.${randomUUID()}.reclaim`;
			try {
				await rename(lockPath, tomb);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					continue;
				}
				throw wrapStorage(error, `cannot lock storage "${name}"`);
			}
			let captured: string | undefined;
			try {
				captured = await readFile(tomb, "utf8");
			} catch {
				captured = undefined;
			}
			if (captured !== current.raw) {
				if (await restoreCapturedFile(tomb, lockPath, captured)) {
					await rm(tomb, { force: true }).catch(() => undefined);
				}
				// Otherwise the path is occupied by another file; keep the tomb.
				continue;
			}
			await rm(tomb, { force: true }).catch(() => undefined);
			if (!(await claim.held())) {
				continue;
			}
			try {
				if (await createExclusiveFile(lockPath, content)) {
					return newLease();
				}
			} catch (error) {
				throw wrapStorage(error, `cannot lock storage "${name}"`);
			}
			// Another process created the lock in the gap; the loop reports it.
		} finally {
			await claim.release();
		}
	}

	throw storageError(
		`cannot lock storage "${name}"`,
		"Remove the stale lock file from the storage directory and try again.",
	);
}

function imagePathFor(dir: string, name: string): string {
	return join(dir, `${name}.img`);
}

function metaPathFor(dir: string, name: string): string {
	return join(dir, `${name}.json`);
}

/** Engine snapshot write-generation sidecar for a file disk image. */
function sidecarPathFor(imagePath: string): string {
	return `${imagePath}.kwsnap`;
}

/** Create the Node storage controller bound to a cache directory getter. */
export function createNodeStorage(cacheDir: () => string): NodeStorageController {
	const storageDir = (): string => join(cacheDir(), "storage");

	let dataDiskPromise: Promise<Uint8Array> | undefined;
	const dataDiskTemplate = (): Promise<Uint8Array> => {
		dataDiskPromise ??= (async () => {
			try {
				const module = await loadKernelModule(bundledKernelUrl);
				const boot = bundledBoot(module);
				if (boot.datadisk === undefined) {
					throw new MachineError("E_INTERNAL", "the engine bundle carries no data disk template");
				}
				return boot.datadisk;
			} catch (error) {
				dataDiskPromise = undefined;
				throw error;
			}
		})();
		return dataDiskPromise;
	};

	const storage: RuntimeStorage = {
		async inspect(name: string): Promise<StorageMetadata | undefined> {
			validateStorageNameArg(name);
			const imagePath = imagePathFor(storageDir(), name);
			const record = await readStorageRecord(name, metaPathFor(storageDir(), name));
			if (record === undefined) {
				if (await exists(imagePath)) {
					throw storageError(
						`storage "${name}" has a disk image but no metadata (${metaPathFor(storageDir(), name)})`,
						"Remove the stale image, or use another storage name.",
					);
				}
				return undefined;
			}
			if (!(await exists(imagePath))) {
				throw storageError(
					`storage "${name}" is missing its disk image (${imagePath})`,
					"Remove the metadata file to start over, or use another storage name.",
				);
			}
			return toMetadata(record);
		},
		async open(name: string, create: StorageCreate): Promise<RuntimeStorageLease> {
			validateStorageNameArg(name);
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
			const dir = storageDir();
			const imagePath = imagePathFor(dir, name);
			const metaPath = metaPathFor(dir, name);
			try {
				await mkdir(dir, { recursive: true, mode: 0o700 });
			} catch (error) {
				throw wrapStorage(error, `cannot create the storage directory`);
			}
			const lock = await acquireStorageLock(dir, name);
			try {
				const existing = await readStorageRecord(name, metaPath);
				let record: StorageRecord;
				if (existing !== undefined) {
					if (existing.base !== create.base) {
						throw storageError(
							`storage "${name}" belongs to ${existing.template}, not ${create.template}`,
							existing.template === "custom"
								? "Pass the same custom template again, or use another storage name."
								: `Boot with ${existing.template}, or use another storage name.`,
						);
					}
					if (!(await exists(imagePath))) {
						throw storageError(
							`storage "${name}" is missing its disk image (${imagePath})`,
							"Remove the metadata file to start over, or use another storage name.",
						);
					}
					record = existing;
				} else {
					if (await exists(imagePath)) {
						throw storageError(
							`storage "${name}" has a disk image but no metadata (${metaPath})`,
							"Remove the stale image, or use another storage name.",
						);
					}
					const template = await dataDiskTemplate();
					try {
						await createImageFromKwsparse(imagePath, template);
					} catch (error) {
						await rm(imagePath, { force: true }).catch(() => undefined);
						throw wrapStorage(error, `cannot create storage "${name}"`);
					}
					record = {
						version: STORAGE_VERSION,
						name,
						base: create.base,
						template: templateForBase(create.base),
						createdAt: new Date().toISOString(),
					};
					try {
						await writeStorageRecord(metaPath, record);
					} catch (error) {
						await rm(imagePath, { force: true }).catch(() => undefined);
						throw wrapStorage(error, `cannot write metadata for storage "${name}"`);
					}
				}
				const info = toMetadata(record);
				return {
					disks: [{ kind: "file", path: imagePath }],
					info,
					release: () => lock.release(),
				};
			} catch (error) {
				await lock.release();
				throw error instanceof MachineError
					? error
					: wrapStorage(error, `cannot open storage "${name}"`);
			}
		},
	};

	const list = async (): Promise<StorageInfo[]> => {
		const dir = storageDir();
		let entries: { name: string; isFile(): boolean; isSymbolicLink(): boolean }[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return [];
			}
			throw wrapStorage(error, "cannot read the storage directory");
		}
		const names = new Set<string>();
		for (const entry of entries) {
			if (!entry.isFile() && !entry.isSymbolicLink()) {
				continue;
			}
			let candidate: string | undefined;
			if (entry.name.endsWith(".json")) {
				candidate = entry.name.slice(0, -".json".length);
			} else if (entry.name.endsWith(".img")) {
				candidate = entry.name.slice(0, -".img".length);
			}
			if (candidate !== undefined && STORAGE_NAME_PATTERN.test(candidate)) {
				names.add(candidate);
			}
		}
		const results: StorageInfo[] = [];
		for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
			const metaPath = metaPathFor(dir, name);
			const imagePath = imagePathFor(dir, name);
			let record: StorageRecord | undefined;
			let metadataError: MachineError | undefined;
			try {
				record = await readStorageRecord(name, metaPath);
			} catch (error) {
				if (error instanceof MachineError) {
					metadataError = error;
				} else {
					metadataError = wrapStorage(error, `cannot read metadata for storage "${name}"`);
				}
			}
			let stats: { size: number; blocks?: number } | undefined;
			try {
				const imageStats = await stat(imagePath);
				if (imageStats.isFile()) {
					stats = {
						size: imageStats.size,
						...(typeof imageStats.blocks === "number" ? { blocks: imageStats.blocks } : {}),
					};
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					metadataError ??= wrapStorage(
						error,
						`cannot inspect the disk image for storage "${name}"`,
					);
				}
			}
			const imageExists = stats !== undefined;
			let status: StorageStatus;
			let detail: string | undefined;
			let pid: number | undefined;
			if (metadataError !== undefined) {
				status = "corrupt";
				detail = metadataError.message;
			} else if (record === undefined) {
				if (!imageExists) {
					continue;
				}
				status = "orphan";
				detail = `disk image has no metadata (${metaPath})`;
			} else if (!imageExists) {
				status = "missing-disk";
				detail = `metadata has no disk image (${imagePath})`;
			} else {
				let livePid: number | undefined;
				try {
					const lockState = await readLockSettled(
						join(dir, `${name}.lock`),
						`the lock for storage "${name}"`,
					);
					if (lockState !== undefined && lockIsLive(lockState)) {
						livePid = lockState.pid;
					}
				} catch {
					// A lock file we cannot inspect does not change the storage state.
				}
				if (livePid !== undefined) {
					status = "in-use";
					pid = livePid;
					detail = `in use by process ${livePid}`;
				} else {
					status = "ready";
				}
			}
			results.push({
				name,
				status,
				...(record !== undefined
					? { base: record.base, template: record.template, createdAt: record.createdAt }
					: {}),
				...(detail !== undefined ? { detail } : {}),
				...(pid !== undefined ? { pid } : {}),
				...(stats !== undefined
					? {
							sizeBytes: stats.size,
							...(stats.blocks !== undefined ? { allocatedBytes: stats.blocks * 512 } : {}),
						}
					: {}),
			});
		}
		return results;
	};

	const remove = async (name: string): Promise<StorageRemoveResult> => {
		validateStorageNameArg(name);
		const dir = storageDir();
		const metaPath = metaPathFor(dir, name);
		const imagePath = imagePathFor(dir, name);
		const sidecarPath = sidecarPathFor(imagePath);
		if (
			!(await exists(dir)) ||
			!((await exists(metaPath)) || (await exists(imagePath)) || (await exists(sidecarPath)))
		) {
			throw storageError(
				`storage "${name}" does not exist`,
				'Run "nocket storage list" to see the existing storages.',
			);
		}
		const lock = await acquireStorageLock(dir, name);
		try {
			const removed: string[] = [];
			for (const path of [metaPath, imagePath, sidecarPath]) {
				if (await exists(path)) {
					await rm(path, { force: true });
					removed.push(basename(path));
				}
			}
			if (removed.length === 0) {
				throw storageError(
					`storage "${name}" does not exist`,
					'Run "nocket storage list" to see the existing storages.',
				);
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

	const exportArchive = async (name: string, destination: string): Promise<StorageExportResult> => {
		validateStorageNameArg(name);
		const dir = storageDir();
		const metaPath = metaPathFor(dir, name);
		const imagePath = imagePathFor(dir, name);
		if (!(await exists(dir))) {
			throw storageError(
				`storage "${name}" does not exist`,
				'Run "nocket storage list" to see the existing storages.',
			);
		}
		const lock = await acquireStorageLock(dir, name);
		try {
			const record = await readStorageRecord(name, metaPath);
			if (record === undefined) {
				if (await exists(imagePath)) {
					throw storageError(
						`storage "${name}" has a disk image but no metadata (${metaPath})`,
						"Remove the stale image, or use another storage name.",
					);
				}
				throw storageError(
					`storage "${name}" does not exist`,
					'Run "nocket storage list" to see the existing storages.',
				);
			}
			if (!(await exists(imagePath))) {
				throw storageError(
					`storage "${name}" is missing its disk image (${imagePath})`,
					"Remove the metadata file to start over, or use another storage name.",
				);
			}
			const output = resolve(destination);
			if (
				output === resolve(imagePath) ||
				output === resolve(metaPath) ||
				output === resolve(join(dir, `${name}.lock`))
			) {
				throw storageError(
					`refusing to export storage "${name}" over its own storage files (${output})`,
					"Pass a different output path, for example nocket storage export <name> <file.nocket>.",
				);
			}
			const written = await writeStorageArchive({
				imagePath,
				destination: output,
				name: record.name,
				base: record.base,
				template: record.template,
				createdAt: record.createdAt,
				engineVersion: enginePackageJson.version,
			});
			return { name, ...written };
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
		source: string,
		options: StorageImportOptions = {},
	): Promise<StorageImportResult> => {
		const sourcePath = resolve(source);
		const parsed = await readStorageArchiveHeader(sourcePath);
		const targetName = options.name ?? parsed.header.name;
		validateStorageNameArg(targetName);
		const force = options.force === true;
		const dir = storageDir();
		try {
			await mkdir(dir, { recursive: true, mode: 0o700 });
		} catch (error) {
			throw wrapStorage(error, "cannot create the storage directory");
		}
		const metaPath = metaPathFor(dir, targetName);
		const imagePath = imagePathFor(dir, targetName);
		const sidecarPath = sidecarPathFor(imagePath);
		const lock = await acquireStorageLock(dir, targetName);
		const tempImagePath = join(dir, `.${targetName}.img.import.${process.pid}.${randomUUID()}.tmp`);
		try {
			const existingFiles: string[] = [];
			for (const path of [metaPath, imagePath, sidecarPath]) {
				if (await exists(path)) {
					existingFiles.push(path);
				}
			}
			if (existingFiles.length > 0 && !force) {
				throw storageError(
					`storage "${targetName}" already exists`,
					`Pass --name <other-name> to import under a different name, or --force to replace it.`,
				);
			}
			const extracted = await extractStorageArchive(sourcePath, tempImagePath);
			const record: StorageRecord = {
				version: STORAGE_VERSION,
				name: targetName,
				base: extracted.header.base,
				template: extracted.header.template,
				createdAt: extracted.header.createdAt,
			};
			if (existingFiles.length === 0) {
				await rename(tempImagePath, imagePath);
				try {
					await writeStorageRecord(metaPath, record);
				} catch (error) {
					await rm(imagePath, { force: true }).catch(() => undefined);
					throw error;
				}
			} else {
				const token = `${process.pid}.${randomUUID()}`;
				const backups = existingFiles.map((path) => ({
					path,
					backup: join(dir, `.${basename(path)}.${token}.bak`),
				}));
				const moved: typeof backups = [];
				let placedImage = false;
				try {
					for (const entry of backups) {
						await rename(entry.path, entry.backup);
						moved.push(entry);
					}
					await rename(tempImagePath, imagePath);
					placedImage = true;
					await writeStorageRecord(metaPath, record);
				} catch (error) {
					await rm(metaPath, { force: true }).catch(() => undefined);
					if (placedImage) {
						await rm(imagePath, { force: true }).catch(() => undefined);
					}
					for (const entry of moved.reverse()) {
						await rename(entry.backup, entry.path).catch(() => undefined);
					}
					throw error;
				}
				for (const entry of backups) {
					await rm(entry.backup, { force: true }).catch(() => undefined);
				}
			}
			return {
				name: targetName,
				base: record.base,
				template: record.template,
				createdAt: record.createdAt,
				replaced: existingFiles.length > 0,
				archiveBytes: parsed.fileSize,
				bodyBytes: extracted.bodyBytes,
				diskSize: extracted.diskSize,
				blocks: extracted.blocks,
			};
		} catch (error) {
			if (error instanceof MachineError) {
				throw error;
			}
			throw wrapStorage(error, `cannot import storage "${targetName}"`);
		} finally {
			await rm(tempImagePath, { force: true }).catch(() => undefined);
			await lock.release();
		}
	};

	return { storage, list, remove, exportArchive, importArchive };
}
