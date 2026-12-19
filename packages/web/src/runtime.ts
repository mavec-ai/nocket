/**
 * Browser runtime for nocket: the pinned unkernel engine running in a Web
 * Worker by default (with an inline fallback for contexts that block blob
 * workers), vsock fetch endpoints, IndexedDB-backed persistent storage and the
 * same-origin Alpine image shipped next to the bundle.
 */

import type { Runtime } from "@nocket/core";
import { MachineError } from "@nocket/core";
import type { CreateKernelOptions, KernelHandle } from "unkernel";
import { BootError } from "unkernel";
import enginePackageJson from "unkernel/package.json" with { type: "json" };
import { checkSupport, createKernel, isNetSpec, opfsAvailable, opfsBlocker } from "unkernel/web";
import packageJson from "../package.json" with { type: "json" };
import {
	createWebStorage,
	type WebStorageBackend,
	type WebStorageController,
	type WebStorageMigrationProgress,
} from "./storage.ts";
import { probeBlobWorker, type WorkerProbeResult } from "./worker.ts";

/** SHA-256 of the engine release's alpine.erofs (recorded as the distro stamp). */
export const ALPINE_IMAGE_SHA256 =
	"562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc";

/** Kernel threading mode for the browser runtime. */
export type WebTransport = "auto" | "worker" | "inline";

export interface WebRuntimeOptions {
	/**
	 * "auto" (default) runs the kernel in a Web Worker when blob workers work
	 * and falls back to the inline page-thread kernel otherwise; "worker"
	 * requires a worker; "inline" always runs on the page thread.
	 */
	transport?: WebTransport;
	/**
	 * Backend for new storages and imports: "idb" (default, works everywhere)
	 * or "opfs" (needs a secure context, OPFS and the Web Worker transport).
	 * Existing storages keep their recorded backend.
	 */
	storageBackend?: WebStorageBackend;
	/**
	 * When true, opening an existing IndexedDB storage migrates it to OPFS
	 * once (requires the Web Worker transport and no custom network backend).
	 */
	migrateToOpfs?: boolean;
	/** Progress events for boot-time IDB → OPFS migration. */
	onStorageMigrationProgress?: (progress: WebStorageMigrationProgress) => void;
}

function engineLog(message: string): void {
	const debug = (globalThis as { NOCKET_DEBUG?: boolean }).NOCKET_DEBUG === true;
	if (debug) {
		console.log(`[engine] ${message}`);
	}
}

function errorSummary(error: unknown): string {
	if (error instanceof Error) {
		return error.message.length > 0 ? error.message : error.name || String(error);
	}
	return String(error);
}

function isDistroLoadFailure(error: unknown): boolean {
	return error instanceof BootError && error.message.startsWith("distro:");
}

function wrapDistroLoadError(error: unknown): MachineError {
	if (error instanceof MachineError) {
		return error;
	}
	const raw = error instanceof Error ? error.message : String(error);
	const message = raw.startsWith("distro: ") ? raw.slice("distro: ".length) : raw;
	return new MachineError("E_TEMPLATE", `cannot load the distro image: ${message}`, {
		hint: "Check that the image URL is reachable over HTTPS with Range requests and CORS (Accept-Ranges and Access-Control-Expose-Headers: Content-Range).",
		cause: error,
	});
}

const WORKER_INFRA_MESSAGE =
	/^(?:the kernel worker (?:failed to start|exited unexpectedly)|kernel worker error:)/;

function isWorkerInfrastructureFailure(error: unknown): boolean {
	if (!(error instanceof BootError)) {
		return false;
	}
	if (error.stage === "boot") {
		return WORKER_INFRA_MESSAGE.test(error.message);
	}
	if (error.stage === "support") {
		return error.message.startsWith("createKernel({ worker: true })");
	}
	return false;
}

function workerUnsupportedError(reason: string): MachineError {
	return new MachineError("E_UNSUPPORTED", `cannot run the kernel in a Web Worker: ${reason}`, {
		hint: 'Allow blob workers in your Content-Security-Policy (worker-src blob:), or use the inline transport with createWebNocket({ transport: "inline" }).',
	});
}

function normalizeTransport(value: WebTransport | undefined): WebTransport {
	const transport = value ?? "auto";
	if (transport !== "auto" && transport !== "worker" && transport !== "inline") {
		throw new MachineError("E_OPTION", 'transport must be "auto", "worker" or "inline"', {
			hint: 'Use transport: "auto" (default), "worker" or "inline".',
		});
	}
	return transport;
}

function normalizeWebOptions(options: WebRuntimeOptions): {
	transport: WebTransport;
	storageBackend: WebStorageBackend;
	migrateToOpfs: boolean;
	onStorageMigrationProgress?: (progress: WebStorageMigrationProgress) => void;
} {
	const transport = normalizeTransport(options.transport);
	const storageBackend = options.storageBackend ?? "idb";
	if (storageBackend !== "idb" && storageBackend !== "opfs") {
		throw new MachineError("E_OPTION", 'storageBackend must be "idb" or "opfs"', {
			hint: 'Use "idb" (default) or "opfs".',
		});
	}
	if (options.migrateToOpfs !== undefined && typeof options.migrateToOpfs !== "boolean") {
		throw new MachineError("E_OPTION", "migrateToOpfs must be a boolean", {
			hint: "Pass true to migrate IndexedDB storages to OPFS on boot.",
		});
	}
	if (
		options.onStorageMigrationProgress !== undefined &&
		typeof options.onStorageMigrationProgress !== "function"
	) {
		throw new MachineError("E_OPTION", "onStorageMigrationProgress must be a function");
	}
	return {
		transport,
		storageBackend,
		migrateToOpfs: options.migrateToOpfs === true,
		...(options.onStorageMigrationProgress !== undefined
			? { onStorageMigrationProgress: options.onStorageMigrationProgress }
			: {}),
	};
}

function hasWorkerCompatibleNet(options: CreateKernelOptions): boolean {
	return options.net === undefined || isNetSpec(options.net);
}

async function createKernelWithLogs(
	options: CreateKernelOptions,
	worker: boolean,
	logs: string[],
): Promise<KernelHandle> {
	let collecting = true;
	const log = (message: string) => {
		if (collecting) {
			logs.push(message);
		}
		engineLog(message);
	};
	try {
		const withLog = { ...options, log, ...(worker ? { worker: true } : {}) };
		const kernel = worker
			? await createKernel(withLog as CreateKernelOptions & { worker: true })
			: await createKernel(withLog as CreateKernelOptions & { worker?: false });
		return kernel as KernelHandle;
	} finally {
		collecting = false;
	}
}

/** The web Runtime plus direct access to its storage management helpers. */
export interface WebRuntime extends Runtime {
	readonly storageController: WebStorageController;
}

export function createWebRuntime(options: WebRuntimeOptions = {}): WebRuntime {
	const { transport, storageBackend, migrateToOpfs, onStorageMigrationProgress } =
		normalizeWebOptions(options);
	let probePromise: Promise<WorkerProbeResult> | undefined;
	const probeWorker = (): Promise<WorkerProbeResult> => {
		probePromise ??= probeBlobWorker();
		return probePromise;
	};
	const checkOpfsReady = async (): Promise<void> => {
		if (transport === "inline") {
			throw new MachineError("E_UNSUPPORTED", "OPFS storage requires the Web Worker transport", {
				hint: 'Use createWebNocket({ transport: "worker", storageBackend: "opfs" }) or the default auto transport with blob workers allowed, or use storageBackend: "idb".',
			});
		}
		const probe = await probeWorker();
		if (!probe.ok) {
			throw new MachineError(
				"E_UNSUPPORTED",
				`OPFS storage needs a blob Web Worker: ${probe.reason}`,
				{
					hint: 'Allow blob workers in your Content-Security-Policy (worker-src blob:), or use storageBackend: "idb" (the default).',
				},
			);
		}
		const blocker = opfsBlocker();
		if (blocker !== null) {
			throw new MachineError("E_UNSUPPORTED", `OPFS storage is not available: ${blocker}`, {
				hint: 'Use a secure context in a browser with OPFS, or use storageBackend: "idb" (the default).',
			});
		}
		if (!(await opfsAvailable())) {
			throw new MachineError(
				"E_UNSUPPORTED",
				"OPFS storage is not available: the browser refused the origin private file system",
				{
					hint: 'Private windows may refuse OPFS; use storageBackend: "idb" (the default).',
				},
			);
		}
	};
	const webStorage = createWebStorage({
		backend: storageBackend,
		migrateToOpfs,
		...(onStorageMigrationProgress !== undefined
			? { onMigrationProgress: onStorageMigrationProgress }
			: {}),
		checkOpfsReady,
	});
	return {
		name: "web",
		version: packageJson.version,
		engineVersion: enginePackageJson.version,
		supports: { storage: true, hostEndpoints: false },
		storage: webStorage.storage,
		storageController: webStorage,
		async checkSupport() {
			return checkSupport();
		},
		async createKernel(kernelOptions) {
			const distro = kernelOptions.distro;
			if (typeof distro === "string" && !/^https?:\/\//i.test(distro)) {
				throw new MachineError(
					"E_UNSUPPORTED",
					"host distro image paths are not available on web",
					{ hint: 'Pass template: { url: "https://…/image.erofs" } instead.' },
				);
			}
			const pending = webStorage.pendingFor(kernelOptions.disks);
			const needsOpfsWorker = (kernelOptions.disks ?? []).some(
				(disk) =>
					typeof disk === "object" &&
					disk !== null &&
					"kind" in disk &&
					disk.kind === "data" &&
					"backend" in disk &&
					disk.backend === "opfs",
			);
			if (needsOpfsWorker && transport === "inline") {
				await webStorage.discard(pending);
				throw new MachineError("E_UNSUPPORTED", "OPFS storage requires the Web Worker transport", {
					hint: 'Use createWebNocket({ transport: "worker", storageBackend: "opfs" }) or the default auto transport with blob workers allowed, or export the storage and import it with backend: "idb".',
				});
			}
			if (needsOpfsWorker && !hasWorkerCompatibleNet(kernelOptions)) {
				await webStorage.discard(pending);
				throw new MachineError(
					"E_UNSUPPORTED",
					"OPFS storage cannot run with a custom network backend or policy",
					{
						hint: 'Custom network backends/policies run on the inline transport. Boot without a custom net/policy (browser net "auto" is off), or export/import the storage with backend: "idb".',
					},
				);
			}
			let useWorker = false;
			if (transport !== "inline") {
				if (!hasWorkerCompatibleNet(kernelOptions)) {
					if (transport === "worker") {
						await webStorage.discard(pending);
						throw new MachineError(
							"E_UNSUPPORTED",
							"custom network backends require the inline transport on web",
							{
								hint: 'Use net: "off", or create the machine with createWebNocket({ transport: "inline" }).',
							},
						);
					}
					engineLog("custom network backend: using the inline transport");
				} else {
					const probe = await probeWorker();
					if (probe.ok) {
						useWorker = true;
					} else if (transport === "worker") {
						await webStorage.discard(pending);
						throw workerUnsupportedError(probe.reason);
					} else if (needsOpfsWorker) {
						await webStorage.discard(pending);
						throw new MachineError(
							"E_UNSUPPORTED",
							`OPFS storage needs a blob Web Worker: ${probe.reason}`,
							{
								hint: 'Allow blob workers in your Content-Security-Policy (worker-src blob:), or use storageBackend: "idb" (the default).',
							},
						);
					} else {
						engineLog(`blob workers unavailable (${probe.reason}); using the inline transport`);
					}
				}
			}

			let logs: string[] = [];
			let kernel: KernelHandle | undefined;
			if (useWorker) {
				try {
					kernel = await createKernelWithLogs(kernelOptions, true, logs);
				} catch (error) {
					if (transport === "auto" && isWorkerInfrastructureFailure(error)) {
						engineLog(`worker kernel failed to start (${errorSummary(error)}); retrying inline`);
						logs = [];
					} else {
						await webStorage.discard(pending);
						if (transport === "worker" && isWorkerInfrastructureFailure(error)) {
							throw workerUnsupportedError(errorSummary(error));
						}
						if (
							distro !== undefined &&
							(isDistroLoadFailure(error) || !(error instanceof BootError))
						) {
							throw wrapDistroLoadError(error);
						}
						throw error;
					}
				}
			}
			if (kernel === undefined) {
				try {
					kernel = await createKernelWithLogs(kernelOptions, false, logs);
				} catch (error) {
					await webStorage.discard(pending);
					if (
						distro !== undefined &&
						(isDistroLoadFailure(error) || !(error instanceof BootError))
					) {
						throw wrapDistroLoadError(error);
					}
					throw error;
				}
			}

			try {
				const storageDisks = webStorage.storageDisks(kernelOptions.disks);
				if (storageDisks.length > 0) {
					const fallback = logs.find((line) =>
						line.includes("data disk: not attached persistently"),
					);
					if (fallback !== undefined) {
						const marker = "not attached persistently:";
						const detail = fallback.slice(fallback.indexOf(marker) + marker.length).trim();
						const storageName = storageDisks[0]?.storageName ?? "storage";
						throw new MachineError(
							"E_STORAGE",
							`cannot open storage "${storageName}" in this browser${detail.length > 0 ? `: ${detail}` : ""}`,
							{
								hint: "The browser could not attach the storage's data disk (IndexedDB or OPFS; private mode, storage quota, or incompatible saved data). Free storage, clear site data, or use another storage name.",
							},
						);
					}
				}
				for (const entry of pending) {
					await webStorage.commit(entry);
				}
			} catch (error) {
				await kernel.stop().catch(() => undefined);
				await kernel.exited.catch(() => undefined);
				await webStorage.discard(pending);
				if (error instanceof MachineError) {
					throw error;
				}
				if (distro !== undefined && (isDistroLoadFailure(error) || !(error instanceof BootError))) {
					throw wrapDistroLoadError(error);
				}
				throw error;
			}
			return kernel;
		},
		async resolveDistro(name) {
			if (name !== "alpine") {
				return undefined;
			}
			return {
				kind: "http",
				// Literal URL: bundlers recognize this asset pattern, like unkernel.wasm.
				url: new URL("./alpine.erofs", import.meta.url).href,
				sha256: ALPINE_IMAGE_SHA256,
			};
		},
	};
}
