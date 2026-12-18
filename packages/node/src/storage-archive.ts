/**
 * Sparse storage archive codec for Node.
 *
 * Exports an ext4 data disk image as a compact gzipped kwsparse file (only
 * non-zero 4 KiB blocks) inside the shared Nocket archive container, and
 * imports such an archive back into a sparse image file while verifying the
 * magic, header, SHA-256 checksum, kwsparse layout and exact length.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { open, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import type { OfficialTemplateName, StorageArchiveHeader, TemplateBase } from "@nocket/core";
import {
	encodeStorageArchiveHeader,
	MachineError,
	parseStorageArchiveHeader,
	STORAGE_ARCHIVE_BLOCK_SIZE,
	STORAGE_ARCHIVE_FORMAT,
	STORAGE_ARCHIVE_MAGIC,
	STORAGE_ARCHIVE_MAX_DISK_SIZE,
	STORAGE_ARCHIVE_MAX_HEADER_BYTES,
	STORAGE_ARCHIVE_VERSION,
} from "@nocket/core";
import { isZeroBlock, kwsparseHeader } from "unkernel/node";
import { isRecord, storageError } from "./errors.ts";

const BLOCK = STORAGE_ARCHIVE_BLOCK_SIZE;
const SCAN_CHUNK_BLOCKS = 1024; // 4 MiB read buffer per pass
const KWSPARSE_MAGIC = "KWSPARS1";
const KWSPARSE_HEADER_BYTES = 24;

export interface StorageArchiveSource {
	readonly name: string;
	readonly base: TemplateBase;
	readonly template: OfficialTemplateName | "custom";
	readonly createdAt: string;
	readonly engineVersion: string;
}

export interface StorageArchiveWriteInput extends StorageArchiveSource {
	readonly imagePath: string;
	readonly destination: string;
}

export interface StorageArchiveWriteResult {
	readonly path: string;
	/** Archive file size in bytes. */
	readonly bytes: number;
	/** Compressed kwsparse body size in bytes. */
	readonly bodyBytes: number;
	readonly diskSize: number;
	readonly blocks: number;
	/** SHA-256 of the compressed body (also recorded in the header). */
	readonly sha256: string;
}

export interface StorageArchiveReadResult {
	readonly header: StorageArchiveHeader;
	readonly blocks: number;
	readonly diskSize: number;
	readonly bodyBytes: number;
}

function archiveError(message: string, cause?: unknown): MachineError {
	return storageError(
		message,
		"The storage archive is corrupt or incompatible; export the storage again or use another archive.",
		cause,
	);
}

/** Read exactly `target.length` bytes at `position`; throws on a short read. */
async function readExactAt(fh: FileHandle, target: Buffer, position: number): Promise<void> {
	let filled = 0;
	while (filled < target.length) {
		const { bytesRead } = await fh.read(target, filled, target.length - filled, position + filled);
		if (bytesRead === 0) {
			throw new Error("unexpected end of file");
		}
		filled += bytesRead;
	}
}

/** Read up to `target.length` bytes from position 0 until EOF. */
async function readUpTo(fh: FileHandle, target: Buffer): Promise<number> {
	let filled = 0;
	while (filled < target.length) {
		const { bytesRead } = await fh.read(target, filled, target.length - filled, filled);
		if (bytesRead === 0) {
			break;
		}
		filled += bytesRead;
	}
	return filled;
}

interface SparseScan {
	readonly size: number;
	readonly mtimeMs: number;
	readonly indices: number[];
}

async function scanSparseImage(imagePath: string): Promise<SparseScan> {
	const fh = await open(imagePath, "r");
	try {
		const stats = await fh.stat();
		if (!stats.isFile()) {
			throw archiveError(`storage disk is not a regular file: ${imagePath}`);
		}
		if (stats.size <= 0 || stats.size > STORAGE_ARCHIVE_MAX_DISK_SIZE || stats.size % BLOCK !== 0) {
			throw archiveError(
				`storage disk has an unsupported size (${stats.size} bytes); expected a positive multiple of ${BLOCK} up to ${STORAGE_ARCHIVE_MAX_DISK_SIZE}`,
			);
		}
		const zero = Buffer.alloc(BLOCK);
		const buffer = Buffer.allocUnsafe(SCAN_CHUNK_BLOCKS * BLOCK);
		const indices: number[] = [];
		let blockBase = 0;
		for (let position = 0; position < stats.size; position += buffer.length) {
			const length = Math.min(buffer.length, stats.size - position);
			const slice = buffer.subarray(0, length);
			await readExactAt(fh, slice, position);
			for (let offset = 0; offset < length; offset += BLOCK) {
				if (!slice.subarray(offset, offset + BLOCK).equals(zero)) {
					indices.push(blockBase + offset / BLOCK);
				}
			}
			blockBase += length / BLOCK;
		}
		return { size: stats.size, mtimeMs: stats.mtimeMs, indices };
	} finally {
		await fh.close();
	}
}

/** Yield the kwsparse header and every non-zero block in ascending order. */
async function* kwsparseBlocks(imagePath: string, scan: SparseScan): AsyncGenerator<Buffer> {
	yield Buffer.from(kwsparseHeader(scan.size, BLOCK, scan.indices));
	if (scan.indices.length === 0) {
		return;
	}
	const fh = await open(imagePath, "r");
	try {
		const zero = Buffer.alloc(BLOCK);
		const buffer = Buffer.allocUnsafe(SCAN_CHUNK_BLOCKS * BLOCK);
		let blockBase = 0;
		let emitted = 0;
		for (let position = 0; position < scan.size; position += buffer.length) {
			const length = Math.min(buffer.length, scan.size - position);
			const slice = buffer.subarray(0, length);
			await readExactAt(fh, slice, position);
			for (let offset = 0; offset < length; offset += BLOCK) {
				const block = slice.subarray(offset, offset + BLOCK);
				if (!block.equals(zero)) {
					const expected = scan.indices[emitted];
					const index = blockBase + offset / BLOCK;
					if (expected !== index) {
						throw new Error("the storage disk changed while it was being exported");
					}
					emitted++;
					yield Buffer.from(block);
				}
			}
			blockBase += length / BLOCK;
		}
		if (emitted !== scan.indices.length) {
			throw new Error("the storage disk changed while it was being exported");
		}
		const after = await fh.stat();
		if (after.size !== scan.size || after.mtimeMs !== scan.mtimeMs) {
			throw new Error("the storage disk changed while it was being exported");
		}
	} finally {
		await fh.close();
	}
}

async function hashFile(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk as Buffer);
	}
	return hash.digest("hex");
}

/** Write a Node storage image to a versioned `.nocket` archive file. */
export async function writeStorageArchive(
	input: StorageArchiveWriteInput,
): Promise<StorageArchiveWriteResult> {
	const destination = resolve(input.destination);
	const dir = dirname(destination);
	const token = `${process.pid}.${randomUUID()}`;
	const bodyPath = join(dir, `.nocket-storage-body.${token}.tmp`);
	const finalTmp = join(dir, `.${basename(destination)}.${token}.tmp`);
	try {
		const scan = await scanSparseImage(input.imagePath);
		await pipeline(
			Readable.from(kwsparseBlocks(input.imagePath, scan)),
			createGzip({ level: 9 }),
			createWriteStream(bodyPath, { flags: "wx", mode: 0o600 }),
		);
		const bodyStats = await stat(bodyPath);
		const sha256 = await hashFile(bodyPath);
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
				size: scan.size,
				blockSize: BLOCK,
				blocks: scan.indices.length,
				sha256,
			},
		};
		const headerBytes = Buffer.from(encodeStorageArchiveHeader(header));
		const out = await open(finalTmp, "wx", 0o600);
		try {
			await out.writeFile(headerBytes);
		} finally {
			await out.close();
		}
		await pipeline(
			createReadStream(bodyPath),
			createWriteStream(finalTmp, { flags: "a", mode: 0o600 }),
		);
		await rename(finalTmp, destination);
		const finalStats = await stat(destination);
		return {
			path: destination,
			bytes: finalStats.size,
			bodyBytes: bodyStats.size,
			diskSize: scan.size,
			blocks: scan.indices.length,
			sha256,
		};
	} catch (error) {
		if (error instanceof MachineError) {
			throw error;
		}
		throw storageError(
			`cannot export storage archive to ${destination}: ${error instanceof Error ? error.message : String(error)}`,
			"Check that the output directory exists and is writable, and that the storage disk is not damaged.",
			error,
		);
	} finally {
		await rm(bodyPath, { force: true }).catch(() => undefined);
		await rm(finalTmp, { force: true }).catch(() => undefined);
	}
}

/** Read and validate the magic + header lines of a storage archive. */
export async function readStorageArchiveHeader(source: string): Promise<{
	header: StorageArchiveHeader;
	bodyOffset: number;
	fileSize: number;
}> {
	const path = resolve(source);
	let fh: FileHandle | undefined;
	try {
		fh = await open(path, "r");
		const stats = await fh.stat();
		if (!stats.isFile()) {
			throw archiveError(`storage archive is not a regular file: ${path}`);
		}
		const limit = STORAGE_ARCHIVE_MAGIC.length + 1 + STORAGE_ARCHIVE_MAX_HEADER_BYTES + 2;
		const buffer = Buffer.alloc(Math.min(stats.size, limit));
		await readUpTo(fh, buffer);
		const firstNewline = buffer.indexOf(0x0a);
		if (
			firstNewline < 0 ||
			buffer.subarray(0, firstNewline).toString("utf8") !== STORAGE_ARCHIVE_MAGIC
		) {
			throw archiveError("not a Nocket storage archive (missing or wrong magic line)");
		}
		const secondNewline = buffer.indexOf(0x0a, firstNewline + 1);
		if (secondNewline < 0) {
			throw archiveError("storage archive header is truncated or too large");
		}
		const headerText = buffer.subarray(firstNewline + 1, secondNewline).toString("utf8");
		const header = parseStorageArchiveHeader(headerText);
		const bodyOffset = secondNewline + 1;
		if (bodyOffset >= stats.size) {
			throw archiveError("storage archive has no disk body");
		}
		return { header, bodyOffset, fileSize: stats.size };
	} catch (error) {
		if (error instanceof MachineError) {
			throw error;
		}
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw storageError(
				`storage archive not found: ${path}`,
				"Check the archive path and try again.",
			);
		}
		throw storageError(
			`cannot read storage archive ${path}: ${error instanceof Error ? error.message : String(error)}`,
			"Check permissions of the archive file and that it is a Nocket storage archive.",
			error,
		);
	} finally {
		await fh?.close().catch(() => undefined);
	}
}

/** Stream a gzipped kwsparse body into a sparse image file. */
class KwsparseImageWriter extends Writable {
	#fh: FileHandle;
	#header: StorageArchiveHeader;
	#headerBuf = Buffer.alloc(KWSPARSE_HEADER_BYTES);
	#headerFill = 0;
	#phase: "header" | "indices" | "data" | "expect-end" = "header";
	#indices: number[] = [];
	#indexCarry: Buffer = Buffer.alloc(0);
	#blockBuf = Buffer.alloc(BLOCK);
	#blockFill = 0;
	#blockCursor = 0;
	#blocksWritten = 0;

	constructor(fh: FileHandle, header: StorageArchiveHeader) {
		super();
		this.#fh = fh;
		this.#header = header;
	}

	#parseHeader(): void {
		if (this.#headerBuf.subarray(0, 8).toString("latin1") !== KWSPARSE_MAGIC) {
			throw archiveError("storage archive body is not a kwsparse disk image");
		}
		const size = this.#headerBuf.readBigUInt64LE(8);
		if (size > BigInt(Number.MAX_SAFE_INTEGER) || Number(size) !== this.#header.disk.size) {
			throw archiveError(
				`storage archive disk size mismatch (header ${this.#header.disk.size}, kwsparse ${size.toString()})`,
			);
		}
		const blockSize = this.#headerBuf.readUInt32LE(16);
		if (blockSize !== BLOCK) {
			throw archiveError(`storage archive kwsparse block size is ${blockSize} (expected ${BLOCK})`);
		}
		const count = this.#headerBuf.readUInt32LE(20);
		if (count !== this.#header.disk.blocks) {
			throw archiveError(
				`storage archive block count mismatch (header ${this.#header.disk.blocks}, kwsparse ${count})`,
			);
		}
		if (count === 0) {
			this.#phase = "expect-end";
		}
	}

	async #writeBlock(index: number, block: Buffer): Promise<void> {
		if (isZeroBlock(block)) {
			throw archiveError("storage archive kwsparse body contains an all-zero block");
		}
		let written = 0;
		while (written < block.length) {
			const result = await this.#fh.write(block, written, block.length - written, index * BLOCK);
			if (result.bytesWritten <= 0) {
				throw new Error("could not write the imported disk image");
			}
			written += result.bytesWritten;
		}
	}

	async #process(chunk: Buffer): Promise<void> {
		let offset = 0;
		while (offset < chunk.length) {
			if (this.#phase === "header") {
				const take = Math.min(KWSPARSE_HEADER_BYTES - this.#headerFill, chunk.length - offset);
				chunk.copy(this.#headerBuf, this.#headerFill, offset, offset + take);
				this.#headerFill += take;
				offset += take;
				if (this.#headerFill === KWSPARSE_HEADER_BYTES) {
					this.#parseHeader();
					this.#phase = this.#header.disk.blocks === 0 ? "expect-end" : "indices";
				}
				continue;
			}
			if (this.#phase === "indices") {
				const need = 8 - this.#indexCarry.length;
				const take = Math.min(need, chunk.length - offset);
				this.#indexCarry = Buffer.concat([this.#indexCarry, chunk.subarray(offset, offset + take)]);
				offset += take;
				if (this.#indexCarry.length === 8) {
					const value = this.#indexCarry.readBigUInt64LE(0);
					const maxBlocks = BigInt(this.#header.disk.size / BLOCK);
					if (value >= maxBlocks) {
						throw archiveError(
							`storage archive block index ${value.toString()} is outside the disk`,
						);
					}
					const index = Number(value);
					const previous = this.#indices[this.#indices.length - 1];
					if (previous !== undefined && index <= previous) {
						throw archiveError("storage archive block indices are not strictly ascending");
					}
					this.#indices.push(index);
					this.#indexCarry = Buffer.alloc(0);
					if (this.#indices.length === this.#header.disk.blocks) {
						this.#phase = "data";
					}
				}
				continue;
			}
			if (this.#phase === "data") {
				const index = this.#indices[this.#blockCursor];
				if (index === undefined) {
					throw archiveError("storage archive has more block data than its header declares");
				}
				const take = Math.min(BLOCK - this.#blockFill, chunk.length - offset);
				chunk.copy(this.#blockBuf, this.#blockFill, offset, offset + take);
				this.#blockFill += take;
				offset += take;
				if (this.#blockFill === BLOCK) {
					await this.#writeBlock(index, this.#blockBuf);
					this.#blocksWritten++;
					this.#blockCursor++;
					this.#blockFill = 0;
					if (this.#blockCursor === this.#header.disk.blocks) {
						this.#phase = "expect-end";
					}
				}
				continue;
			}
			throw archiveError("storage archive disk stream has trailing bytes");
		}
	}

	override _write(
		chunk: Buffer | string,
		encoding: BufferEncoding,
		callback: (error?: Error | null) => void,
	): void {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
		this.#process(buffer).then(
			() => callback(),
			(error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
		);
	}

	override _final(callback: (error?: Error | null) => void): void {
		void (async () => {
			if (
				this.#phase !== "expect-end" ||
				this.#blocksWritten !== this.#header.disk.blocks ||
				this.#blockCursor !== this.#header.disk.blocks ||
				this.#blockFill !== 0
			) {
				throw archiveError("storage archive disk body is truncated");
			}
			await this.#fh.truncate(this.#header.disk.size);
			await this.#fh.sync();
		})().then(
			() => callback(),
			(error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
		);
	}
}

/**
 * Verify a storage archive and extract its disk to a new sparse image file.
 * The target image must not exist; on any error it is removed.
 */
export async function extractStorageArchive(
	source: string,
	targetImagePath: string,
): Promise<StorageArchiveReadResult> {
	const parsed = await readStorageArchiveHeader(source);
	const { header, bodyOffset, fileSize } = parsed;
	const fh = await open(targetImagePath, "wx", 0o600);
	try {
		const writer = new KwsparseImageWriter(fh, header);
		const hash = createHash("sha256");
		const hashing = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				hash.update(chunk);
				callback(null, chunk);
			},
		});
		await pipeline(
			createReadStream(resolve(source), { start: bodyOffset }),
			hashing,
			createGunzip(),
			writer,
		);
		const digest = hash.digest("hex");
		if (digest !== header.disk.sha256) {
			throw archiveError(
				"storage archive checksum mismatch (the archive body is corrupt or was modified)",
			);
		}
		await fh.close();
		return {
			header,
			blocks: header.disk.blocks,
			diskSize: header.disk.size,
			bodyBytes: fileSize - bodyOffset,
		};
	} catch (error) {
		await fh.close().catch(() => undefined);
		await rm(targetImagePath, { force: true }).catch(() => undefined);
		if (error instanceof MachineError) {
			throw error;
		}
		if (isRecord(error) && typeof error.code === "string" && error.code.startsWith("Z_")) {
			throw archiveError(
				`storage archive body is not valid gzip data (${error instanceof Error ? error.message : String(error)})`,
				error,
			);
		}
		throw archiveError(
			`cannot import storage archive: ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}
}
