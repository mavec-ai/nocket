/**
 * Node runtime for vmly: the pinned unkernel engine with real host sockets,
 * file-backed template snapshots and persistent data disks.
 */

import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Endpoint, Runtime, RuntimeDownloadProgress, RuntimeEndpointTarget } from "@vmly/core";
import { MachineError } from "@vmly/core";
import type { DiskSpec, DistroSource, GuestSocket, KernelHandle } from "unkernel";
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

const SNAPSHOT_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const STORAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export interface NodeRuntimeOptions {
	/** Override the cache directory (default: resolveCacheDir()). */
	cacheDir?: string;
}

/**
 * Where Node keeps caches: `VMLY_CACHE_DIR`, else `$XDG_CACHE_HOME/vmly`,
 * else `~/.cache/vmly`.
 */
export function resolveCacheDir(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	const explicit = env.VMLY_CACHE_DIR?.trim();
	if (explicit !== undefined && explicit.length > 0) {
		return isAbsolute(explicit) ? explicit : resolve(explicit);
	}
	const xdg = env.XDG_CACHE_HOME?.trim();
	if (xdg !== undefined && xdg.length > 0) {
		const base = isAbsolute(xdg) ? xdg : resolve(xdg);
		return join(base, "vmly");
	}
	return join(home, ".cache", "vmly");
}

function optionError(message: string, hint?: string): MachineError {
	return new MachineError("E_OPTION", message, hint === undefined ? {} : { hint });
}

function validSnapshotKey(key: string): boolean {
	return typeof key === "string" && SNAPSHOT_KEY.test(key) && !key.includes("..");
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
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

/** Create the Node runtime used by the `vmly` CLI and Node SDK. */
export function createNodeRuntime(options: NodeRuntimeOptions = {}): Runtime {
	const version = packageJson.version;
	const engineVersion = enginePackageJson.version;
	const cacheDir = (): string =>
		options.cacheDir !== undefined ? resolve(options.cacheDir) : resolveCacheDir();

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

	const snapshotPath = (key: string): string => {
		if (!validSnapshotKey(key)) {
			throw optionError(`invalid template snapshot key: ${JSON.stringify(key)}`);
		}
		const dir = engineVersion.replace(/[^A-Za-z0-9._-]/g, "_");
		return join(cacheDir(), "templates", dir, `${key}.snapshot`);
	};

	const runtime: Runtime = {
		name: "node",
		version,
		engineVersion,
		supports: { storage: true, snapshotTemplates: true, hostEndpoints: true },
		cacheDir,
		checkSupport,
		async createKernel(kernelOptions) {
			return (await createKernel({
				...kernelOptions,
				log: (message: string) => {
					if (process.env.VMLY_DEBUG === "1") {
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
			return fetchDistro("alpine", {
				cacheDir: join(cacheDir(), "distros"),
				...(signal !== undefined ? { signal } : {}),
				onProgress: (progress) => {
					if (progress.stage === "download") {
						onProgress?.({ loaded: progress.loaded, total: progress.total });
					} else if (progress.stage === "done") {
						onProgress?.({ done: true, cached: progress.cached === true });
					}
				},
			});
		},
		templateSnapshot: {
			async get(key: string): Promise<Uint8Array | undefined> {
				const path = snapshotPath(key);
				try {
					const bytes = await readFile(path);
					return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") {
						return undefined;
					}
					throw error;
				}
			},
			async put(key: string, bytes: Uint8Array): Promise<void> {
				const path = snapshotPath(key);
				await mkdir(dirname(path), { recursive: true });
				const temp = `${path}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
				try {
					await writeFile(temp, bytes, { mode: 0o644 });
					await rename(temp, path);
				} catch (error) {
					await rm(temp, { force: true }).catch(() => {});
					throw error;
				}
			},
		},
		storage: {
			async prepare(name: string): Promise<{ disks: DiskSpec[] }> {
				if (typeof name !== "string" || !STORAGE_NAME.test(name)) {
					throw optionError(`invalid storage name: ${JSON.stringify(name)}`);
				}
				const dir = join(cacheDir(), "storage");
				const path = join(dir, `${name}.img`);
				await mkdir(dir, { recursive: true });
				if (!(await exists(path))) {
					const template = await dataDiskTemplate();
					try {
						await createImageFromKwsparse(path, template);
					} catch (error) {
						// Another process may have created the image in the meantime.
						if (!(await exists(path))) {
							throw error;
						}
					}
				}
				return { disks: [{ kind: "file", path }] };
			},
		},
		createEndpoint: createHostEndpoint,
	};
	return runtime;
}
