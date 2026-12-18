/**
 * Browser runtime for nocket: the pinned unkernel engine running inline in the
 * page (no Web Worker requirement), vsock fetch endpoints and no host
 * storage. Persistent storage is a Node feature for now.
 */

import type { Runtime } from "@nocket/core";
import { MachineError } from "@nocket/core";
import type { KernelHandle } from "unkernel";
import enginePackageJson from "unkernel/package.json" with { type: "json" };
import { checkSupport, createKernel } from "unkernel/web";
import packageJson from "../package.json" with { type: "json" };

export function createWebRuntime(): Runtime {
	return {
		name: "web",
		version: packageJson.version,
		engineVersion: enginePackageJson.version,
		supports: { storage: false, hostEndpoints: false },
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
					const debug = (globalThis as { NOCKET_DEBUG?: boolean }).NOCKET_DEBUG === true;
					if (debug) {
						console.log(`[engine] ${message}`);
					}
				},
			})) as KernelHandle;
		},
		async resolveDistro() {
			return undefined;
		},
	};
}
