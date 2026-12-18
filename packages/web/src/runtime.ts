/**
 * Browser runtime for vmly: the pinned unkernel engine with inline
 * execution in the page (no Web Worker requirement), vsock fetch endpoints
 * and no host storage. Recipe snapshots and persistent storage are Node
 * features for now.
 */

import type { Runtime } from "@vmly/core";
import { MachineError } from "@vmly/core";
import type { KernelHandle } from "unkernel";
import enginePackageJson from "unkernel/package.json" with { type: "json" };
import { checkSupport, createKernel } from "unkernel/web";
import packageJson from "../package.json" with { type: "json" };

export function createWebRuntime(): Runtime {
	return {
		name: "web",
		version: packageJson.version,
		engineVersion: enginePackageJson.version,
		supports: { storage: false, snapshotTemplates: false, hostEndpoints: false },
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
			return (await createKernel({
				...options,
				log: (message: string) => {
					const debug = (globalThis as { VMLY_DEBUG?: boolean }).VMLY_DEBUG === true;
					if (debug) {
						console.log(`[engine] ${message}`);
					}
				},
			})) as KernelHandle;
		},
		async resolveDistro() {
			return undefined;
		},
		templateSnapshot: {
			async get() {
				return undefined;
			},
			async put() {
				throw new MachineError("E_UNSUPPORTED", "template snapshots are not supported on web");
			},
		},
	};
}
