/**
 * Page-thread reader/writer for engine OPFS data disks.
 *
 * The pinned engine stores a data disk in
 * `navigator.storage.getDirectory()/kwdisk/<diskName>-<version>/` as:
 * - `meta`: two 4096-byte header slots (`KWOPFSH1`, JSON length, CRC32, JSON);
 *   the newer slot by `seq` wins, and the header is complete only after a
 *   format finished;
 * - `e<N>`: raw extent files, `OPFS_EXTENT` bytes each (4 KiB disk blocks).
 *
 * Storage management runs on the page thread; these helpers use File System
 * Access API async handles (`getFile`, `createWritable`) while kernels use
 * the engine's dedicated-worker `OpfsDisk` on the same directory. Format
 * validation mirrors `OpfsDisk`/`dataDiskInfo` so both sides see one format.
 */
import type { OpfsHeader } from "unkernel/web";
import { isZeroBlock, OPFS_EXTENT } from "unkernel/web";

export const OPFS_BLOCK_SIZE = 4096;
export const OPFS_ROOT_DIRECTORY = "kwdisk";

const HEADER_MAGIC = "KWOPFSH1";
const HEADER_SLOT = 4096;
const HEADER_SLOTS = 2;
const BLOCKS_PER_EXTENT = OPFS_EXTENT / OPFS_BLOCK_SIZE;

export class OpfsFormatError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OpfsFormatError";
	}
}

export class OpfsNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OpfsNotFoundError";
	}
}

interface AsyncDirectory {
	keys(): AsyncIterable<string>;
	entries(): AsyncIterable<[string, FileSystemHandle]>;
}

function isNotFound(error: unknown): boolean {
	return error instanceof Error && error.name === "NotFoundError";
}

let crcTable: Uint32Array | undefined;

function crc32(bytes: Uint8Array): number {
	if (crcTable === undefined) {
		crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) {
				c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			}
			crcTable[n] = c >>> 0;
		}
	}
	let c = 0xffffffff;
	for (const byte of bytes) {
		c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function toHex(bytes: Uint8Array): string {
	let hex = "";
	for (const byte of bytes) {
		hex += byte.toString(16).padStart(2, "0");
	}
	return hex;
}

/** A fresh 16-byte random OPFS disk uid (same shape as the engine's). */
export function newOpfsUid(): string {
	return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

function encodeHeaderSlot(header: OpfsHeader): Uint8Array {
	const json = new TextEncoder().encode(JSON.stringify(header));
	if (json.length > HEADER_SLOT - 16) {
		throw new OpfsFormatError("OPFS disk header is too large");
	}
	const out = new Uint8Array(HEADER_SLOT);
	for (let index = 0; index < HEADER_MAGIC.length; index++) {
		out[index] = HEADER_MAGIC.charCodeAt(index);
	}
	const view = new DataView(out.buffer);
	view.setUint32(8, json.length, true);
	view.setUint32(12, crc32(json), true);
	out.set(json, 16);
	return out;
}

async function directoryNames(dir: FileSystemDirectoryHandle): Promise<string[]> {
	const names: string[] = [];
	const asyncDir = dir as unknown as AsyncDirectory;
	for await (const name of asyncDir.keys()) {
		names.push(name);
	}
	return names;
}

async function getKwdiskDirectory(create: boolean): Promise<FileSystemDirectoryHandle | null> {
	const root = await navigator.storage.getDirectory();
	try {
		return await root.getDirectoryHandle(OPFS_ROOT_DIRECTORY, { create });
	} catch (error) {
		if (!create && isNotFound(error)) {
			return null;
		}
		throw error;
	}
}

/** Names of every directory under OPFS `kwdisk/` (disk ids). */
export async function listOpfsDiskIds(): Promise<string[]> {
	const dir = await getKwdiskDirectory(false);
	if (dir === null) {
		return [];
	}
	const ids: string[] = [];
	const asyncDir = dir as unknown as AsyncDirectory;
	for await (const [name, handle] of asyncDir.entries()) {
		if (handle.kind === "directory") {
			ids.push(name);
		}
	}
	ids.sort((left, right) => left.localeCompare(right));
	return ids;
}

/** Get one OPFS disk directory, or `null` when missing and `create` is false. */
export async function getOpfsDiskDirectory(
	diskId: string,
	create: boolean,
): Promise<FileSystemDirectoryHandle | null> {
	const root = await getKwdiskDirectory(create);
	if (root === null) {
		return null;
	}
	try {
		return await root.getDirectoryHandle(diskId, { create });
	} catch (error) {
		if (!create && isNotFound(error)) {
			return null;
		}
		throw error;
	}
}

/** Delete an OPFS disk directory recursively; returns false when it was absent. */
export async function removeOpfsDiskDirectory(diskId: string): Promise<boolean> {
	const root = await getKwdiskDirectory(false);
	if (root === null) {
		return false;
	}
	try {
		await root.removeEntry(diskId, { recursive: true });
		return true;
	} catch (error) {
		if (isNotFound(error)) {
			return false;
		}
		throw error;
	}
}

export interface OpfsReadResult {
	/** Non-zero 4 KiB blocks passed to the callback. */
	readonly blocks: number;
	/** Extent files read. */
	readonly extents: number;
}

/**
 * Read a complete OPFS data disk and emit its non-zero 4 KiB blocks in
 * ascending block order (the same sparse content as the engine's
 * `OpfsDisk.exportParts()`). Throws `OpfsNotFoundError` when the directory is
 * missing and `OpfsFormatError` for invalid layout/extents.
 */
export async function readOpfsBlocks(
	diskId: string,
	size: number,
	onBlock: (index: number, data: Uint8Array) => void,
): Promise<OpfsReadResult> {
	if (!Number.isSafeInteger(size) || size <= 0 || size % OPFS_BLOCK_SIZE !== 0) {
		throw new OpfsFormatError(`OPFS disk has invalid size ${size}`);
	}
	const dir = await getOpfsDiskDirectory(diskId, false);
	if (dir === null) {
		throw new OpfsNotFoundError(`OPFS disk ${diskId} is missing`);
	}
	const totalBlocks = size / OPFS_BLOCK_SIZE;
	const extents: Array<{ index: number; file: FileSystemFileHandle }> = [];
	const asyncDir = dir as unknown as AsyncDirectory;
	for await (const [name, handle] of asyncDir.entries()) {
		if (name === "meta") {
			continue;
		}
		const match = /^e(\d+)$/.exec(name);
		if (match?.[1] === undefined) {
			throw new OpfsFormatError(
				`OPFS disk ${diskId} has an unexpected entry ${JSON.stringify(name)}`,
			);
		}
		if (handle.kind !== "file") {
			throw new OpfsFormatError(`OPFS disk ${diskId} entry ${name} is not a file`);
		}
		const index = Number(match[1]);
		if (!Number.isSafeInteger(index) || index < 0) {
			throw new OpfsFormatError(`OPFS disk ${diskId} has an invalid extent name ${name}`);
		}
		extents.push({ index, file: handle as FileSystemFileHandle });
	}
	extents.sort((left, right) => left.index - right.index);
	let previous = -1;
	let blocks = 0;
	for (const { index, file } of extents) {
		if (index === previous) {
			throw new OpfsFormatError(`OPFS disk ${diskId} has duplicate extent e${index}`);
		}
		previous = index;
		const start = index * OPFS_EXTENT;
		if (start >= size) {
			throw new OpfsFormatError(`OPFS disk ${diskId} extent e${index} is past the disk end`);
		}
		const span = Math.min(OPFS_EXTENT, size - start);
		const blob = await file.getFile();
		if (blob.size > span) {
			throw new OpfsFormatError(
				`OPFS disk ${diskId} extent e${index} is ${blob.size} bytes, beyond its ${span}-byte span`,
			);
		}
		if (blob.size === 0) {
			continue;
		}
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const padded = new Uint8Array(Math.ceil(bytes.length / OPFS_BLOCK_SIZE) * OPFS_BLOCK_SIZE);
		padded.set(bytes);
		for (let offset = 0; offset < padded.length; offset += OPFS_BLOCK_SIZE) {
			const block = padded.subarray(offset, offset + OPFS_BLOCK_SIZE);
			if (isZeroBlock(block)) {
				continue;
			}
			const blockIndex = index * BLOCKS_PER_EXTENT + offset / OPFS_BLOCK_SIZE;
			if (blockIndex >= totalBlocks) {
				throw new OpfsFormatError(
					`OPFS disk ${diskId} extent e${index} has a block past the disk end`,
				);
			}
			onBlock(blockIndex, block.slice());
			blocks++;
		}
	}
	return { blocks, extents: extents.length };
}

export interface OpfsWriteInput {
	readonly size: number;
	readonly uid?: string;
	readonly gen?: number;
	readonly origin?: string;
	readonly from?: string;
	/** Sparse 4 KiB blocks in strictly ascending index order. */
	readonly blocks:
		| AsyncIterable<readonly [number, Uint8Array]>
		| Iterable<readonly [number, Uint8Array]>;
}

export interface OpfsWriteResult {
	readonly diskId: string;
	readonly identity: string;
	readonly size: number;
	readonly uid: string;
	readonly gen: number;
	/** Non-zero blocks written. */
	readonly blocks: number;
	/** Extent-file bytes written (sum of the highest written offset per extent). */
	readonly bytes: number;
	readonly extents: number;
}

async function* asAsyncBlocks(
	blocks: OpfsWriteInput["blocks"],
): AsyncGenerator<readonly [number, Uint8Array]> {
	const asyncIterator = (blocks as Partial<AsyncIterable<readonly [number, Uint8Array]>>)[
		Symbol.asyncIterator
	];
	if (typeof asyncIterator === "function") {
		for await (const entry of blocks as AsyncIterable<readonly [number, Uint8Array]>) {
			yield entry;
		}
		return;
	}
	for (const entry of blocks as Iterable<readonly [number, Uint8Array]>) {
		yield entry;
	}
}

/**
 * Write a complete engine-compatible OPFS data disk in `kwdisk/<diskId>/`.
 * The directory is cleared first; extent files are written before the complete
 * `meta` header so no reader sees a partial disk as complete. On failure the
 * whole directory is removed best-effort.
 */
export async function writeOpfsDisk(
	diskId: string,
	input: OpfsWriteInput,
): Promise<OpfsWriteResult> {
	if (!/^[a-z0-9][a-z0-9._@-]{0,127}$/i.test(diskId) || diskId.includes("..")) {
		throw new OpfsFormatError(`invalid OPFS disk id ${JSON.stringify(diskId)}`);
	}
	const { size } = input;
	if (!Number.isSafeInteger(size) || size <= 0 || size % OPFS_BLOCK_SIZE !== 0) {
		throw new OpfsFormatError(`OPFS disk has invalid size ${size}`);
	}
	const uid = input.uid ?? newOpfsUid();
	if (typeof uid !== "string" || uid.length === 0) {
		throw new OpfsFormatError("OPFS disk uid must be a non-empty string");
	}
	const gen = input.gen ?? 0;
	if (!Number.isSafeInteger(gen) || gen < 0) {
		throw new OpfsFormatError(`OPFS disk generation must be a non-negative integer, got ${gen}`);
	}
	const identity = `${diskId} size=${size} bs=${OPFS_BLOCK_SIZE}`;
	const totalBlocks = size / OPFS_BLOCK_SIZE;
	let bytes = 0;
	let blocks = 0;
	let extents = 0;
	let dir: FileSystemDirectoryHandle | undefined;
	try {
		const kwdisk = await getKwdiskDirectory(true);
		if (kwdisk === null) {
			throw new OpfsFormatError("OPFS kwdisk directory is unavailable");
		}
		dir = await kwdisk.getDirectoryHandle(diskId, { create: true });
		for (const name of await directoryNames(dir)) {
			await dir.removeEntry(name, { recursive: true });
		}
		let currentExtent = -1;
		let pending: Array<[number, Uint8Array]> = [];
		let pendingEnd = 0;
		const flush = async (): Promise<void> => {
			if (currentExtent < 0 || pending.length === 0) {
				return;
			}
			const buffer = new Uint8Array(pendingEnd);
			for (const [offset, data] of pending) {
				buffer.set(data, offset);
			}
			const handle = await dir?.getFileHandle(`e${currentExtent}`, { create: true });
			if (handle === undefined) {
				throw new OpfsFormatError("OPFS disk directory is unavailable");
			}
			const writable = await handle.createWritable();
			try {
				await writable.write(buffer);
				await writable.close();
			} catch (error) {
				await writable.abort().catch(() => undefined);
				throw error;
			}
			bytes += pendingEnd;
			extents++;
			pending = [];
			pendingEnd = 0;
		};
		let previousIndex = -1;
		for await (const [index, data] of asAsyncBlocks(input.blocks)) {
			if (!Number.isSafeInteger(index) || index < 0 || index >= totalBlocks) {
				throw new OpfsFormatError(`block index ${index} is outside the OPFS disk`);
			}
			if (data.length === 0) {
				continue;
			}
			if (data.length !== OPFS_BLOCK_SIZE) {
				throw new OpfsFormatError(
					`block ${index} has ${data.length} bytes (expected ${OPFS_BLOCK_SIZE})`,
				);
			}
			if (isZeroBlock(data)) {
				continue;
			}
			if (index <= previousIndex) {
				throw new OpfsFormatError("OPFS blocks must be strictly ascending without duplicates");
			}
			previousIndex = index;
			const start = index * OPFS_BLOCK_SIZE;
			const extent = Math.floor(start / OPFS_EXTENT);
			const offset = start - extent * OPFS_EXTENT;
			if (extent !== currentExtent) {
				await flush();
				currentExtent = extent;
			}
			pending.push([offset, data]);
			pendingEnd = Math.max(pendingEnd, offset + data.length);
			blocks++;
		}
		await flush();
		if (dir === undefined) {
			throw new OpfsFormatError("OPFS disk directory is unavailable");
		}
		const now = Date.now();
		const header: OpfsHeader = {
			v: 1,
			seq: 1,
			identity,
			size,
			extent: OPFS_EXTENT,
			uid,
			gen,
			complete: true,
			...(input.origin !== undefined ? { origin: input.origin } : {}),
			...(input.from !== undefined ? { from: input.from } : {}),
			created: now,
			updated: now,
		};
		const meta = new Uint8Array(HEADER_SLOT * HEADER_SLOTS);
		meta.set(encodeHeaderSlot(header), HEADER_SLOT);
		const metaHandle = await dir.getFileHandle("meta", { create: true });
		const writable = await metaHandle.createWritable();
		try {
			await writable.write(meta);
			await writable.close();
		} catch (error) {
			await writable.abort().catch(() => undefined);
			throw error;
		}
		return { diskId, identity, size, uid, gen, blocks, bytes, extents };
	} catch (error) {
		await removeOpfsDiskDirectory(diskId).catch(() => undefined);
		throw error;
	}
}
