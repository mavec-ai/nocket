/**
 * The host-side filesystem API (`machine.fs`).
 *
 * `fs` operates on host mounts only: `/work` (always present) and any mounts
 * passed to `Machine.boot({ mounts })`. Paths are guest-absolute; anything
 * outside a mount is `E_PATH`. Plain object trees are wrapped in `MemoryFs`.
 */

import { type Fs, type FsFile, type FsSource, type FsTree, MemoryFs } from "unkernel";
import { MachineError } from "./errors.ts";
import { normalizeGuestPath, resolveMount } from "./path.ts";

export type FsEntryType = "file" | "dir" | "symlink";

export interface FsEntry {
	name: string;
	type: FsEntryType;
}

export interface FsApi {
	/** Read a file as bytes. */
	read(path: string): Promise<Uint8Array>;
	/** Read a file as UTF-8 text. */
	readText(path: string): Promise<string>;
	/** Create or replace a file; missing parent directories are created. */
	write(path: string, data: string | Uint8Array): Promise<void>;
	/** List a directory, sorted by name, without `.` and `..`. */
	list(path: string): Promise<FsEntry[]>;
}

export interface NormalizedMounts {
	/** Mount root → filesystem, used by the fs API. */
	mounts: Map<string, Fs>;
	/** The same mounts as a plain record for the kernel. */
	kernelMounts: Record<string, Fs>;
}

const CHUNK = 256 * 1024;
const WRITE_CHUNK = 1024 * 1024;
const encoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFs(value: unknown): value is Fs {
	return (
		isPlainObject(value) &&
		typeof value.getattr === "function" &&
		typeof value.readdir === "function" &&
		typeof value.open === "function"
	);
}

function optionError(message: string, hint?: string): MachineError {
	return new MachineError("E_OPTION", message, hint === undefined ? {} : { hint });
}

/**
 * Validate and normalize `BootOptions.mounts`. Always ensures `/work` exists
 * (an empty `MemoryFs` when the caller did not provide one).
 */
export function normalizeMounts(user?: Record<string, FsSource>): NormalizedMounts {
	const mounts = new Map<string, Fs>();
	if (user !== undefined) {
		if (!isPlainObject(user)) {
			throw optionError(
				"mounts must be an object mapping guest paths to filesystems",
				'Example: mounts: { "/data": { "a.txt": "A" } }',
			);
		}
		for (const [key, value] of Object.entries(user)) {
			let root: string;
			try {
				root = normalizeGuestPath(key);
			} catch {
				throw optionError(
					`invalid mount path: ${JSON.stringify(key)}`,
					'Mount paths must be absolute, for example "/data".',
				);
			}
			if (root === "/") {
				throw optionError(
					'mount path "/" is not allowed',
					"Mount a subdirectory instead, for example /work or /data.",
				);
			}
			if (mounts.has(root)) {
				throw optionError(`duplicate mount path: ${root}`);
			}
			let fs: Fs;
			if (isFs(value)) {
				fs = value;
			} else if (isPlainObject(value)) {
				try {
					fs = new MemoryFs(value as FsTree);
				} catch (error) {
					throw optionError(
						`invalid filesystem for mount ${root}: ${messageOf(error)}`,
						"Use a filesystem instance (MemoryFs) or an object tree of files and directories.",
					);
				}
			} else {
				throw optionError(`mount ${root} must be a filesystem or an object tree`);
			}
			mounts.set(root, fs);
		}
	}
	if (!mounts.has("/work")) {
		mounts.set("/work", new MemoryFs());
	}
	return { mounts, kernelMounts: Object.fromEntries(mounts) };
}

function errnoOf(error: unknown): string | undefined {
	if (error instanceof MachineError) {
		return undefined;
	}
	if (isPlainObject(error) && typeof error.code === "string") {
		return error.code;
	}
	return undefined;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function mapFsError(
	error: unknown,
	action: "read" | "write" | "list",
	guestPath: string,
): MachineError {
	if (error instanceof MachineError) {
		return error;
	}
	const code = errnoOf(error);
	const cause = error;
	switch (code) {
		case "ENOENT":
		case "ENOTDIR":
			if (action === "write") {
				return new MachineError("E_IO", `cannot write ${guestPath}: ${messageOf(error)}`, {
					cause,
				});
			}
			return new MachineError("E_NOT_FOUND", `not found: ${guestPath}`, { cause });
		case "EISDIR":
			return new MachineError(
				"E_IO",
				action === "list" ? `not a directory: ${guestPath}` : `is a directory: ${guestPath}`,
				{ cause },
			);
		case "EACCES":
		case "EPERM":
		case "EROFS":
			return new MachineError("E_IO", `permission denied (${code}): ${guestPath}`, {
				hint: "The host filesystem or file does not allow this operation.",
				cause,
			});
		default:
			return new MachineError(
				"E_IO",
				`filesystem error on ${guestPath}${code ? ` (${code})` : ""}: ${messageOf(error)}`,
				{ cause },
			);
	}
}

function readOnlyError(): MachineError {
	return new MachineError("E_IO", "filesystem is read-only", {
		hint: "The mounted filesystem does not allow writes.",
	});
}

function isMissing(error: unknown): boolean {
	const code = errnoOf(error);
	return code === "ENOENT" || code === "ENOTDIR";
}

async function closeQuietly(file: FsFile): Promise<void> {
	try {
		await file.close?.();
	} catch {
		// Closing a failed handle must not hide the original error.
	}
}

async function ensureParents(fs: Fs, rel: string): Promise<void> {
	const segments = rel.split("/").filter((segment) => segment.length > 0);
	let current = "";
	for (const segment of segments.slice(0, -1)) {
		current += `/${segment}`;
		let existing = true;
		try {
			const attr = await fs.getattr(current);
			if (attr.type !== "dir") {
				throw new MachineError("E_IO", `cannot write: ${current} is not a directory`);
			}
		} catch (error) {
			if (error instanceof MachineError || !isMissing(error)) {
				throw error;
			}
			existing = false;
		}
		if (!existing) {
			if (typeof fs.mkdir !== "function") {
				throw readOnlyError();
			}
			await fs.mkdir(current, 0o755);
		}
	}
}

export function createFsApi(mounts: ReadonlyMap<string, Fs>): FsApi {
	const read = async (path: string): Promise<Uint8Array> => {
		const match = resolveMount(mounts, path);
		try {
			const attr = await match.fs.getattr(match.rel);
			if (attr.type === "dir") {
				throw new MachineError("E_IO", `is a directory: ${normalizeGuestPath(path)}`, {
					hint: "Use fs.list() to list a directory.",
				});
			}
			if (attr.type !== "file") {
				throw new MachineError("E_IO", `not a regular file: ${normalizeGuestPath(path)}`);
			}
			const file = await match.fs.open(match.rel, {
				read: true,
				write: false,
				truncate: false,
				append: false,
			});
			try {
				const chunks: Uint8Array[] = [];
				let offset = 0;
				for (;;) {
					const chunk = await file.read(offset, CHUNK);
					if (chunk.length === 0) {
						break;
					}
					chunks.push(chunk);
					offset += chunk.length;
				}
				const out = new Uint8Array(offset);
				let position = 0;
				for (const chunk of chunks) {
					out.set(chunk, position);
					position += chunk.length;
				}
				return out;
			} finally {
				await closeQuietly(file);
			}
		} catch (error) {
			throw mapFsError(error, "read", normalizeGuestPath(path));
		}
	};

	const readText = async (path: string): Promise<string> => {
		const bytes = await read(path);
		return new TextDecoder().decode(bytes);
	};

	const write = async (path: string, data: string | Uint8Array): Promise<void> => {
		if (typeof data !== "string" && !(data instanceof Uint8Array)) {
			throw new MachineError("E_OPTION", "fs.write: data must be a string or Uint8Array", {
				hint: "Pass UTF-8 text or a Uint8Array of bytes.",
			});
		}
		const guestPath = normalizeGuestPath(path);
		const match = resolveMount(mounts, path);
		const bytes = typeof data === "string" ? encoder.encode(data) : data;
		try {
			let exists = true;
			let attrType: string | undefined;
			try {
				attrType = (await match.fs.getattr(match.rel)).type;
			} catch (error) {
				if (isMissing(error)) {
					exists = false;
				} else {
					throw error;
				}
			}
			if (exists && attrType !== "file") {
				throw new MachineError(
					"E_IO",
					`cannot write ${guestPath}: ${attrType === "dir" ? "is a directory" : `not a regular file (${attrType})`}`,
				);
			}
			await ensureParents(match.fs, match.rel);
			let file: FsFile;
			if (exists) {
				file = await match.fs.open(match.rel, {
					read: false,
					write: true,
					truncate: true,
					append: false,
				});
			} else if (typeof match.fs.create === "function") {
				file = await match.fs.create(match.rel, 0o644);
			} else {
				throw readOnlyError();
			}
			try {
				if (typeof file.write !== "function") {
					throw readOnlyError();
				}
				let offset = 0;
				while (offset < bytes.length) {
					const slice = bytes.subarray(offset, Math.min(offset + WRITE_CHUNK, bytes.length));
					const written = await file.write(offset, slice);
					if (typeof written !== "number" || written <= 0 || written > slice.length) {
						throw new MachineError(
							"E_IO",
							`write failed on ${guestPath}: ${String(written)} bytes written`,
						);
					}
					offset += written;
				}
			} finally {
				await closeQuietly(file);
			}
		} catch (error) {
			throw mapFsError(error, "write", guestPath);
		}
	};

	const list = async (path: string): Promise<FsEntry[]> => {
		const guestPath = normalizeGuestPath(path);
		const match = resolveMount(mounts, path);
		try {
			const attr = await match.fs.getattr(match.rel);
			if (attr.type !== "dir") {
				throw new MachineError("E_IO", `not a directory: ${guestPath}`);
			}
			const entries = await match.fs.readdir(match.rel);
			return entries
				.filter((entry) => entry.name !== "." && entry.name !== "..")
				.map((entry) => ({ name: entry.name, type: entry.type }))
				.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		} catch (error) {
			throw mapFsError(error, "list", guestPath);
		}
	};

	return { read, readText, write, list };
}
