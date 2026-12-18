/**
 * Guest path normalization and host-mount resolution.
 *
 * `machine.fs` only touches host mounts (`/work`, custom mounts), never the
 * guest's root filesystem. Paths are guest-absolute POSIX paths, normalized
 * before matching so `..` cannot escape a mount.
 */

import type { Fs } from "unkernel";
import { MachineError } from "./errors.ts";

/** Normalize an absolute guest path. Relative or empty input throws `E_PATH`. */
export function normalizeGuestPath(input: string): string {
	if (typeof input !== "string" || input.length === 0 || !input.startsWith("/")) {
		throw new MachineError("E_PATH", `path must be absolute: ${JSON.stringify(input)}`, {
			hint: 'Use an absolute path inside a host mount, for example "/work/file.txt".',
		});
	}
	const parts: string[] = [];
	for (const segment of input.split("/")) {
		if (segment === "" || segment === ".") {
			continue;
		}
		if (segment === "..") {
			parts.pop();
			continue;
		}
		parts.push(segment);
	}
	return `/${parts.join("/")}`;
}

export interface MountMatch {
	/** The mount root, for example `/work`. */
	root: string;
	/** The filesystem mounted at `root`. */
	fs: Fs;
	/** The path inside `fs`: `/` for the root, otherwise `/a/b`. */
	rel: string;
}

/** Find the longest mount whose root contains `path` on a segment boundary. */
export function resolveMount(mounts: ReadonlyMap<string, Fs>, path: string): MountMatch {
	const normalized = normalizeGuestPath(path);
	let best: string | undefined;
	for (const root of mounts.keys()) {
		if (normalized === root || normalized.startsWith(`${root}/`)) {
			if (best === undefined || root.length > best.length) {
				best = root;
			}
		}
	}
	if (best === undefined) {
		const mounted = [...mounts.keys()].join(", ") || "(none)";
		throw new MachineError("E_PATH", `path is not inside a host mount: ${normalized}`, {
			hint: `Mounted host paths: ${mounted}. The guest root filesystem is only reachable through exec().`,
		});
	}
	const fs = mounts.get(best);
	if (fs === undefined) {
		throw new MachineError("E_PATH", `path is not inside a host mount: ${normalized}`);
	}
	const rel = normalized.slice(best.length) || "/";
	return { root: best, fs, rel };
}
