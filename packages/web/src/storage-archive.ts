/**
 * Browser storage archive codec: the same `NOCKET-STORAGE-BACKUP 1` container
 * as the Node codec, built with Web Crypto and CompressionStream so archives
 * move between `@nocket/web` (IndexedDB or OPFS disks) and `@nocket/node`
 * (sparse images).
 */
import type { OfficialTemplateName, StorageArchiveHeader, TemplateBase } from "@nocket/core";
import {
	encodeStorageArchiveHeader,
	MachineError,
	parseStorageArchiveHeader,
	STORAGE_ARCHIVE_BLOCK_SIZE,
	STORAGE_ARCHIVE_FORMAT,
	STORAGE_ARCHIVE_MAGIC,
	STORAGE_ARCHIVE_MAX_HEADER_BYTES,
	STORAGE_ARCHIVE_VERSION,
} from "@nocket/core";
import { decodeKwsparse, encodeKwsparse, isZeroBlock } from "unkernel/web";

const BLOCK = STORAGE_ARCHIVE_BLOCK_SIZE;

export interface BrowserStorageArchiveInput {
	readonly name: string;
	readonly base: TemplateBase;
	readonly template: OfficialTemplateName | "custom";
	readonly createdAt: string;
	readonly engineVersion: string;
	readonly size: number;
	readonly blocks: Iterable<[number, Uint8Array]>;
}

export interface BrowserStorageArchiveBuildResult {
	readonly blob: Blob;
	readonly header: StorageArchiveHeader;
	readonly archiveBytes: number;
	readonly bodyBytes: number;
}

export interface BrowserStorageArchiveReadResult {
	readonly header: StorageArchiveHeader;
	readonly blocks: Map<number, Uint8Array>;
	readonly archiveBytes: number;
	readonly bodyBytes: number;
}

function archiveError(message: string, cause?: unknown): MachineError {
	return new MachineError("E_STORAGE", message, {
		hint: "Export the storage again, or pass a valid Nocket storage archive.",
		...(cause !== undefined ? { cause } : {}),
	});
}

function toHex(bytes: Uint8Array): string {
	let hex = "";
	for (const byte of bytes) {
		hex += byte.toString(16).padStart(2, "0");
	}
	return hex;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
	return toHex(new Uint8Array(digest));
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([bytes as unknown as BlobPart])
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
	try {
		const stream = new Blob([bytes as unknown as BlobPart])
			.stream()
			.pipeThrough(new DecompressionStream("gzip"));
		return new Uint8Array(await new Response(stream).arrayBuffer());
	} catch (error) {
		throw archiveError(
			`storage archive body is not valid gzip data: ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}
}

/** Build a compressed storage archive Blob from sparse 4 KiB blocks. */
export async function buildStorageArchive(
	input: BrowserStorageArchiveInput,
): Promise<BrowserStorageArchiveBuildResult> {
	const entries: Array<[number, Uint8Array]> = [];
	const maxBlocks = input.size / BLOCK;
	for (const [index, data] of input.blocks) {
		if (!Number.isSafeInteger(index) || index < 0 || index >= maxBlocks) {
			throw archiveError(`storage block index ${index} is outside the disk`);
		}
		if (data.length === 0) {
			continue;
		}
		if (data.length !== BLOCK) {
			throw archiveError(`storage block ${index} has ${data.length} bytes (expected ${BLOCK})`);
		}
		if (isZeroBlock(data)) {
			continue;
		}
		entries.push([index, data]);
	}
	entries.sort((left, right) => left[0] - right[0]);
	for (let index = 1; index < entries.length; index++) {
		if (entries[index]?.[0] === entries[index - 1]?.[0]) {
			throw archiveError(`storage archive has a duplicate block index ${entries[index]?.[0]}`);
		}
	}
	let kwsparse: Uint8Array;
	try {
		kwsparse = encodeKwsparse({ size: input.size, blockSize: BLOCK, blocks: entries });
	} catch (error) {
		throw archiveError(
			`cannot encode storage disk: ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}
	const body = await gzipBytes(kwsparse);
	const sha256 = await sha256Hex(body);
	const header: StorageArchiveHeader = {
		format: STORAGE_ARCHIVE_FORMAT,
		version: STORAGE_ARCHIVE_VERSION,
		name: input.name,
		base: input.base,
		template: input.template,
		createdAt: input.createdAt,
		engine: input.engineVersion,
		disk: {
			format: "kwsparse+gzip",
			size: input.size,
			blockSize: BLOCK,
			blocks: entries.length,
			sha256,
		},
	};
	const headerBytes = encodeStorageArchiveHeader(header);
	const blob = new Blob([headerBytes as unknown as BlobPart, body as unknown as BlobPart], {
		type: "application/octet-stream",
	});
	return {
		blob,
		header,
		archiveBytes: blob.size,
		bodyBytes: body.byteLength,
	};
}

async function toBytes(input: Blob | ArrayBuffer | Uint8Array): Promise<Uint8Array> {
	if (input instanceof Uint8Array) {
		return input;
	}
	if (input instanceof ArrayBuffer) {
		return new Uint8Array(input);
	}
	if (typeof Blob !== "undefined" && input instanceof Blob) {
		return new Uint8Array(await input.arrayBuffer());
	}
	throw new MachineError("E_OPTION", "storage archive must be a Blob, ArrayBuffer or Uint8Array");
}

/** Parse, verify and decode a storage archive Blob/ArrayBuffer/Uint8Array. */
export async function readStorageArchive(
	input: Blob | ArrayBuffer | Uint8Array,
): Promise<BrowserStorageArchiveReadResult> {
	const bytes = await toBytes(input);
	const prefixLength = Math.min(
		bytes.byteLength,
		STORAGE_ARCHIVE_MAGIC.length + 1 + STORAGE_ARCHIVE_MAX_HEADER_BYTES + 2,
	);
	let firstNewline = -1;
	let secondNewline = -1;
	for (let index = 0; index < prefixLength; index++) {
		if (bytes[index] === 0x0a) {
			if (firstNewline < 0) {
				firstNewline = index;
			} else {
				secondNewline = index;
				break;
			}
		}
	}
	const decoder = new TextDecoder();
	if (
		firstNewline < 0 ||
		decoder.decode(bytes.subarray(0, firstNewline)) !== STORAGE_ARCHIVE_MAGIC
	) {
		throw archiveError("not a Nocket storage archive (missing or wrong magic line)");
	}
	if (secondNewline < 0) {
		throw archiveError("storage archive header is truncated or too large");
	}
	const header = parseStorageArchiveHeader(
		decoder.decode(bytes.subarray(firstNewline + 1, secondNewline)),
	);
	const bodyOffset = secondNewline + 1;
	const body = bytes.subarray(bodyOffset);
	if (body.byteLength === 0) {
		throw archiveError("storage archive has no disk body");
	}
	const digest = await sha256Hex(body);
	if (digest !== header.disk.sha256) {
		throw archiveError(
			"storage archive checksum mismatch (the archive body is corrupt or was modified)",
		);
	}
	const uncompressed = await gunzipBytes(body);
	let blocks: Map<number, Uint8Array>;
	try {
		const image = decodeKwsparse(uncompressed);
		if (image.size !== header.disk.size) {
			throw archiveError(
				`storage archive disk size mismatch (header ${header.disk.size}, kwsparse ${image.size})`,
			);
		}
		if (image.blockSize !== BLOCK) {
			throw archiveError(
				`storage archive kwsparse block size is ${image.blockSize} (expected ${BLOCK})`,
			);
		}
		if (image.indices.length !== header.disk.blocks) {
			throw archiveError(
				`storage archive block count mismatch (header ${header.disk.blocks}, kwsparse ${image.indices.length})`,
			);
		}
		blocks = new Map();
		let previous = -1;
		for (let index = 0; index < image.indices.length; index++) {
			const blockIndex = image.indices[index];
			if (blockIndex === undefined || blockIndex <= previous) {
				throw archiveError("storage archive block indices are not strictly ascending");
			}
			previous = blockIndex;
			const data = image.block(index);
			if (isZeroBlock(data)) {
				throw archiveError("storage archive kwsparse body contains an all-zero block");
			}
			// Copy each block so structured clone (IndexedDB) does not retain/clone
			// the whole decompressed kwsparse buffer for every record.
			blocks.set(blockIndex, data.slice());
		}
	} catch (error) {
		if (error instanceof MachineError) {
			throw error;
		}
		throw archiveError(
			`cannot decode storage archive disk: ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}
	return {
		header,
		blocks,
		archiveBytes: bytes.byteLength,
		bodyBytes: body.byteLength,
	};
}
