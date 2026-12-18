/**
 * Node runtime for nocket: the pinned unkernel engine with real host sockets,
 * named persistent storage (data disks with metadata and locks) and the
 * Alpine template helpers used by the CLI. Storage management (list, remove,
 * export, import) lives in `storage.ts` and is re-exported here.
 */

import { readdir, rm } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
	Endpoint,
	OfficialTemplateName,
	Runtime,
	RuntimeDownloadProgress,
	RuntimeEndpointTarget,
	TemplateAlias,
} from "@nocket/core";
import { MachineError, officialTemplate } from "@nocket/core";
import type { DistroSource, GuestSocket, KernelHandle } from "unkernel";
import { checkSupport, createKernel, directBackend, fetchDistro } from "unkernel/node";
import enginePackageJson from "unkernel/package.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import { exists, isRecord, optionError, wrapStorage } from "./errors.ts";
import {
	createNodeStorage,
	type NodeStorageController,
	type StorageExportResult,
	type StorageImportOptions,
	type StorageImportResult,
	type StorageInfo,
	type StorageRemoveResult,
} from "./storage.ts";

export type {
	StorageExportResult,
	StorageImportOptions,
	StorageImportResult,
	StorageInfo,
	StorageRemoveResult,
	StorageStatus,
} from "./storage.ts";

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
	const nodeStorage: NodeStorageController = createNodeStorage(cacheDir);
	const distrosDir = (): string => join(cacheDir(), "distros");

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
		storage: nodeStorage.storage,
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

function storageFor(options: NodeRuntimeOptions = {}): NodeStorageController {
	return createNodeStorage(() =>
		options.cacheDir !== undefined ? resolve(options.cacheDir) : resolveCacheDir(),
	);
}

/** List named storages in the cache (including corrupt/orphan/locked entries). */
export async function listStorages(options?: NodeRuntimeOptions): Promise<StorageInfo[]> {
	return storageFor(options).list();
}

/** Remove a named storage (refused while another process holds its lock). */
export async function removeStorage(
	name: string,
	options?: NodeRuntimeOptions,
): Promise<StorageRemoveResult> {
	return storageFor(options).remove(name);
}

/** Export a named storage to a single sparse `.nocket` archive file. */
export async function exportStorage(
	name: string,
	destination: string,
	options?: NodeRuntimeOptions,
): Promise<StorageExportResult> {
	return storageFor(options).exportArchive(name, destination);
}

/** Import a `.nocket` storage archive (refuses to replace existing storage unless `force`). */
export async function importStorage(
	source: string,
	options: NodeRuntimeOptions & StorageImportOptions = {},
): Promise<StorageImportResult> {
	const { cacheDir, ...importOptions } = options;
	return storageFor(cacheDir !== undefined ? { cacheDir } : {}).importArchive(
		source,
		importOptions,
	);
}
