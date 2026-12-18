/**
 * Node runtime for nocket: the pinned unkernel engine with real host sockets,
 * named persistent storage (data disks with metadata and locks) and the
 * Alpine template helpers used by the CLI.
 */

import { randomUUID } from "node:crypto";
import {
	access,
	link,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
	Endpoint,
	OfficialTemplateName,
	Runtime,
	RuntimeDownloadProgress,
	RuntimeEndpointTarget,
	RuntimeStorageLease,
	StorageCreate,
	StorageMetadata,
	TemplateAlias,
	TemplateBase,
} from "@nocket/core";
import { MachineError, officialTemplate } from "@nocket/core";
import type { DistroSource, GuestSocket, KernelHandle } from "unkernel";
import {
	bundledBoot,
	bundledKernelUrl,
	checkSupport,
	createImageFromKwsparse,
	createKernel,
	directBackend,
	fetchDistro,
	loadKernelModule,
} from "unkernel/node";
import enginePackageJson from "unkernel/package.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

const STORAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const STORAGE_VERSION = 1;
const BASES: readonly TemplateBase[] = ["base", "alpine", "custom"];

/** Node-only additions on top of the platform-neutral Runtime contract. */
export interface NodeRuntime extends Runtime {
	/** Whether a template (canonical name or alias) is ready offline. */
	templateInstalled(name: OfficialTemplateName | TemplateAlias): Promise<boolean>;
	/** Download/prepare the artifacts a template needs. Idempotent. */
	installTemplate(
		name: OfficialTemplateName | TemplateAlias,
		options?: { onProgress?: (progress: RuntimeDownloadProgress) => void; signal?: AbortSignal },
	): Promise<void>;
	/** Remove downloaded artifacts of a template. True when something was removed. */
	removeTemplate(name: OfficialTemplateName | TemplateAlias): Promise<boolean>;
}

export interface NodeRuntimeOptions {
	/** Override the cache directory (default: resolveCacheDir()). */
	cacheDir?: string;
}

/**
 * Where Node keeps caches: `NOCKET_CACHE_DIR`, else `$XDG_CACHE_HOME/nocket`,
 * else `~/.cache/nocket`.
 */
export function resolveCacheDir(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	const explicit = env.NOCKET_CACHE_DIR?.trim();
	if (explicit !== undefined && explicit.length > 0) {
		return isAbsolute(explicit) ? explicit : resolve(explicit);
	}
	const xdg = env.XDG_CACHE_HOME?.trim();
	if (xdg !== undefined && xdg.length > 0) {
		const base = isAbsolute(xdg) ? xdg : resolve(xdg);
		return join(base, "nocket");
	}
	return join(home, ".cache", "nocket");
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

function wrapStorage(error: unknown, message: string): MachineError {
	if (error instanceof MachineError) {
		return error;
	}
	return storageError(
		`${message}: ${error instanceof Error ? error.message : String(error)}`,
		"Check permissions of the cache directory (NOCKET_CACHE_DIR) and the storage files.",
		error,
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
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
	if (typeof name !== "string" || !STORAGE_NAME.test(name)) {
		throw optionError(
			`invalid storage name: ${JSON.stringify(name)}`,
			"Use 1–64 characters from letters, digits, dot, underscore or hyphen, starting with a letter or digit.",
		);
	}
}

function officialTemplateByName(name: string) {
	const template = officialTemplate(name);
	if (template === undefined) {
		throw optionError(
			`unknown template: ${JSON.stringify(name)}`,
			"Official templates: @nocket/base, @nocket/alpine (aliases: base, alpine).",
		);
	}
	return template;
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

/**
 * A loopback TCP proxy: every accepted connection opens a stream to the
 * guest's `127.0.0.1:<port>` over vsock and pipes bytes both ways.
 */
function createHostEndpoint(target: RuntimeEndpointTarget): Promise<Endpoint> {
	return new Promise<Endpoint>((resolveEndpoint, rejectEndpoint) => {
		const sockets = new Set<net.Socket>();
		const active = new Set<GuestSocket>();
		const server = net.createServer({ allowHalfOpen: true }, (socket) => {
			sockets.add(socket);
			socket.on("error", () => {});
			target.connect().then(
				(guest) => {
					active.add(guest);
					if (socket.destroyed) {
						active.delete(guest);
						void guest.close().catch(() => {});
						return;
					}
					const writer = guest.writable.getWriter();
					const reader = guest.readable.getReader();
					let writerClosed = false;
					const closeWriter = (): void => {
						if (writerClosed) {
							return;
						}
						writerClosed = true;
						void writer.close().catch(() => {});
					};
					const closeGuest = (): void => {
						closeWriter();
						active.delete(guest);
						void guest.close().catch(() => {});
					};
					// Backpressure: pause the client socket until the guest accepted the chunk.
					socket.on("data", (chunk: Buffer) => {
						const copy = new Uint8Array(chunk.byteLength);
						copy.set(chunk);
						socket.pause();
						void writer.write(copy).then(
							() => {
								if (!socket.destroyed) {
									socket.resume();
								}
							},
							() => {
								socket.destroy();
							},
						);
					});
					socket.on("end", closeWriter);
					socket.on("close", () => {
						sockets.delete(socket);
						closeGuest();
					});
					void (async () => {
						try {
							for (;;) {
								const { done, value } = await reader.read();
								if (done || socket.destroyed) {
									break;
								}
								if (!socket.write(value)) {
									await new Promise<void>((resolveDrain) => {
										socket.once("drain", resolveDrain);
										socket.once("close", resolveDrain);
									});
								}
							}
							if (!socket.destroyed) {
								socket.end();
							}
						} catch {
							socket.destroy();
						} finally {
							active.delete(guest);
							void guest.close().catch(() => {});
						}
					})();
				},
				() => {
					socket.destroy();
				},
			);
		});
		server.once("error", rejectEndpoint);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", rejectEndpoint);
			server.on("error", () => {});
			const address = server.address();
			if (address === null || typeof address === "string") {
				server.close();
				rejectEndpoint(new Error("failed to allocate a loopback port"));
				return;
			}
			const url = `http://127.0.0.1:${address.port}`;
			resolveEndpoint({
				port: target.port,
				url,
				fetch: (path = "/", init) => {
					const suffix = path === "" ? "/" : path.startsWith("/") ? path : `/${path}`;
					return fetch(`${url}${suffix}`, init);
				},
				close: async () => {
					for (const socket of sockets) {
						socket.destroy();
					}
					for (const guest of active) {
						void guest.close().catch(() => {});
					}
					active.clear();
					await new Promise<void>((resolveClosed) => {
						server.close(() => resolveClosed());
					});
				},
			});
		});
	});
}

/** Create the Node runtime used by the `nocket` CLI and Node SDK. */
export function createNodeRuntime(options: NodeRuntimeOptions = {}): NodeRuntime {
	const version = packageJson.version;
	const engineVersion = enginePackageJson.version;
	const cacheDir = (): string =>
		options.cacheDir !== undefined ? resolve(options.cacheDir) : resolveCacheDir();
	const storageDir = (): string => join(cacheDir(), "storage");
	const distrosDir = (): string => join(cacheDir(), "distros");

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

	const downloadAlpine = (
		onProgress?: (progress: RuntimeDownloadProgress) => void,
		signal?: AbortSignal,
	): Promise<string> =>
		fetchDistro("alpine", {
			cacheDir: distrosDir(),
			...(signal !== undefined ? { signal } : {}),
			onProgress: (progress) => {
				if (progress.stage === "download") {
					onProgress?.({ loaded: progress.loaded, total: progress.total });
				} else if (progress.stage === "done") {
					onProgress?.({ done: true, cached: progress.cached === true });
				}
			},
		});

	const distroVersionDirs = async (): Promise<string[]> => {
		let entries: { name: string; isDirectory(): boolean }[];
		try {
			entries = await readdir(distrosDir(), { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return [];
			}
			throw wrapStorage(error, "cannot read the distro image cache");
		}
		return entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(distrosDir(), entry.name));
	};

	const alpineImagePaths = async (): Promise<string[]> => {
		const paths: string[] = [];
		for (const dir of await distroVersionDirs()) {
			const candidate = join(dir, "alpine.erofs");
			if (await exists(candidate)) {
				paths.push(candidate);
			}
		}
		return paths;
	};

	const storage: Runtime["storage"] = {
		async inspect(name: string): Promise<StorageMetadata | undefined> {
			validateStorageNameArg(name);
			const imagePath = join(storageDir(), `${name}.img`);
			const record = await readStorageRecord(name, join(storageDir(), `${name}.json`));
			if (record === undefined) {
				if (await exists(imagePath)) {
					throw storageError(
						`storage "${name}" has a disk image but no metadata (${join(storageDir(), `${name}.json`)})`,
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
			const imagePath = join(dir, `${name}.img`);
			const metaPath = join(dir, `${name}.json`);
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

	const runtime: NodeRuntime = {
		name: "node",
		version,
		engineVersion,
		supports: { storage: true, hostEndpoints: true },
		cacheDir,
		checkSupport,
		async createKernel(kernelOptions) {
			return (await createKernel({
				...kernelOptions,
				log: (message: string) => {
					if (process.env.NOCKET_DEBUG === "1") {
						process.stderr.write(`[engine] ${message}\n`);
					}
				},
			})) as KernelHandle;
		},
		defaultNet() {
			return directBackend();
		},
		async resolveDistro(
			_name: "alpine",
			onProgress?: (progress: RuntimeDownloadProgress) => void,
			signal?: AbortSignal,
		): Promise<DistroSource | undefined> {
			return downloadAlpine(onProgress, signal);
		},
		storage,
		createEndpoint: createHostEndpoint,
		async templateInstalled(name: OfficialTemplateName | TemplateAlias): Promise<boolean> {
			const template = officialTemplateByName(name);
			if (template.base === "base") {
				return true;
			}
			return (await alpineImagePaths()).length > 0;
		},
		async installTemplate(
			name: OfficialTemplateName | TemplateAlias,
			installOptions?: {
				onProgress?: (progress: RuntimeDownloadProgress) => void;
				signal?: AbortSignal;
			},
		): Promise<void> {
			const template = officialTemplateByName(name);
			if (template.base === "base") {
				return;
			}
			try {
				await downloadAlpine(installOptions?.onProgress, installOptions?.signal);
			} catch (error) {
				if (error instanceof MachineError) {
					throw error;
				}
				if (installOptions?.signal?.aborted === true) {
					throw new MachineError("E_ABORTED", "installing the template was aborted", {
						cause: error,
					});
				}
				if (isRecord(error) && error.name === "DistroFetchError") {
					const offline = error.offline === true;
					throw new MachineError(
						"E_TEMPLATE",
						`cannot download the alpine image: ${error instanceof Error ? error.message : String(error)}`,
						{
							hint: offline
								? "No network connection and no cached image. Connect once and retry."
								: "Try again, or pass a distro image with template: { path } / { url }.",
							cause: error,
						},
					);
				}
				throw error;
			}
		},
		async removeTemplate(name: OfficialTemplateName | TemplateAlias): Promise<boolean> {
			const template = officialTemplateByName(name);
			if (template.base === "base") {
				throw new MachineError(
					"E_OPTION",
					"template @nocket/base is built in and cannot be removed",
					{
						hint: "Only downloaded distro images can be removed.",
					},
				);
			}
			let removed = false;
			for (const dir of await distroVersionDirs()) {
				let entries: string[];
				try {
					entries = await readdir(dir);
				} catch {
					continue;
				}
				for (const entry of entries) {
					if (entry === "alpine.erofs" || entry.startsWith("alpine.erofs.")) {
						await rm(join(dir, entry), { force: true });
						removed = true;
					}
				}
			}
			return removed;
		},
	};
	return runtime;
}
