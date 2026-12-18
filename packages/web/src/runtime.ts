/**
 * Browser runtime for nocket: the pinned unkernel engine running inline in the
 * page (no Web Worker requirement), vsock fetch endpoints, IndexedDB-backed
 * persistent storage and the same-origin Alpine image shipped next to the
 * bundle.
 */

import type { Runtime } from "@nocket/core";
import { MachineError } from "@nocket/core";
import type { KernelHandle } from "unkernel";
import { BootError } from "unkernel";
import enginePackageJson from "unkernel/package.json" with { type: "json" };
import { checkSupport, createKernel } from "unkernel/web";
import packageJson from "../package.json" with { type: "json" };
import { createWebStorage, type WebStorageController } from "./storage.ts";

/** SHA-256 of the engine release's alpine.erofs (recorded as the distro stamp). */
export const ALPINE_IMAGE_SHA256 =
	"562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc";

function engineLog(message: string): void {
	const debug = (globalThis as { NOCKET_DEBUG?: boolean }).NOCKET_DEBUG === true;
	if (debug) {
		console.log(`[engine] ${message}`);
	}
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

/** The web Runtime plus direct access to its storage management helpers. */
export interface WebRuntime extends Runtime {
	readonly storageController: WebStorageController;
}

export function createWebRuntime(): WebRuntime {
	const webStorage = createWebStorage();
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
		async createKernel(options) {
			const distro = options.distro;
			if (typeof distro === "string" && !/^https?:\/\//i.test(distro)) {
				throw new MachineError(
					"E_UNSUPPORTED",
					"host distro image paths are not available on web",
					{ hint: 'Pass template: { url: "https://…/image.erofs" } instead.' },
				);
			}
			const pending = webStorage.pendingFor(options.disks);
			const logs: string[] = [];
			// Only keep engine logs emitted while the kernel is being created (disk
			// attach messages); runtime logs must not accumulate for the machine's life.
			let collectingLogs = true;
			let kernel: KernelHandle;
			try {
				kernel = (await createKernel({
					...options,
					log: (message: string) => {
						if (collectingLogs) {
							logs.push(message);
						}
						engineLog(message);
					},
				})) as KernelHandle;
			} catch (error) {
				collectingLogs = false;
				await webStorage.discard(pending);
				if (distro !== undefined && (isDistroLoadFailure(error) || !(error instanceof BootError))) {
					throw wrapDistroLoadError(error);
				}
				throw error;
			}
			collectingLogs = false;

			try {
				const storageDisks = webStorage.storageDisks(options.disks);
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
								hint: "The browser could not attach the storage's IndexedDB disk (private mode, storage quota, or incompatible saved data). Free storage, clear site data, or use another storage name.",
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
