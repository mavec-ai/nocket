/**
 * Versioned storage backup container shared by `@nocket/node` and `@nocket/web`.
 *
 * A storage archive is:
 *
 *   NOCKET-STORAGE-BACKUP 1\n
 *   {"format":"nocket-storage","version":1,...}\n
 *   <gzip-compressed kwsparse disk image>
 *
 * The header records the storage metadata plus the disk size, non-zero block
 * count and the SHA-256 of the compressed body. The body is the engine's
 * kwsparse format (4096-byte blocks, non-zero blocks only), so a 4 GiB sparse
 * disk exports as a compact single file and both runtimes can import it.
 */

import { MachineError } from "./errors.ts";
import type { OfficialTemplateName, TemplateBase } from "./templates.ts";

export const STORAGE_ARCHIVE_MAGIC = "NOCKET-STORAGE-BACKUP 1";
export const STORAGE_ARCHIVE_FORMAT = "nocket-storage";
export const STORAGE_ARCHIVE_VERSION = 1;
export const STORAGE_ARCHIVE_BLOCK_SIZE = 4096;
export const STORAGE_ARCHIVE_MAX_DISK_SIZE = 16 * 1024 * 1024 * 1024;
export const STORAGE_ARCHIVE_MAX_HEADER_BYTES = 16 * 1024;
export const STORAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const SHA256_HEX = /^[a-f0-9]{64}$/;
const BASES: readonly TemplateBase[] = ["base", "alpine", "custom"];
const HEADER_KEYS = new Set([
	"format",
	"version",
	"name",
	"base",
	"template",
	"createdAt",
	"engine",
	"disk",
]);
const DISK_KEYS = new Set(["format", "size", "blockSize", "blocks", "sha256"]);

export interface StorageArchiveDisk {
	readonly format: "kwsparse+gzip";
	/** Logical disk size in bytes (a multiple of 4096). */
	readonly size: number;
	readonly blockSize: typeof STORAGE_ARCHIVE_BLOCK_SIZE;
	/** Number of non-zero 4 KiB blocks stored in the body. */
	readonly blocks: number;
	/** Lowercase hex SHA-256 of the compressed body bytes. */
	readonly sha256: string;
}

export interface StorageArchiveHeader {
	readonly format: typeof STORAGE_ARCHIVE_FORMAT;
	readonly version: typeof STORAGE_ARCHIVE_VERSION;
	readonly name: string;
	readonly base: TemplateBase;
	readonly template: OfficialTemplateName | "custom";
	readonly createdAt: string;
	/** Engine version that produced the archive (informational). */
	readonly engine: string;
	readonly disk: StorageArchiveDisk;
}

function archiveError(message: string, cause?: unknown): MachineError {
	return new MachineError("E_STORAGE", message, {
		hint: "Export the storage again with `nocket storage export`, or pass a Nocket storage archive.",
		...(cause !== undefined ? { cause } : {}),
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectedTemplate(base: TemplateBase): OfficialTemplateName | "custom" {
	if (base === "base") {
		return "@nocket/base";
	}
	if (base === "alpine") {
		return "@nocket/alpine";
	}
	return "custom";
}

function rejectUnknownKeys(
	value: Record<string, unknown>,
	allowed: Set<string>,
	label: string,
): void {
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) {
			throw archiveError(`storage archive ${label} has unknown field ${JSON.stringify(key)}`);
		}
	}
}

/** Validate an archive header object; throws `E_STORAGE` when malformed. */
export function validateStorageArchiveHeader(value: unknown): StorageArchiveHeader {
	if (!isRecord(value)) {
		throw archiveError("storage archive header must be a JSON object");
	}
	rejectUnknownKeys(value, HEADER_KEYS, "header");
	if (value.format !== STORAGE_ARCHIVE_FORMAT) {
		throw archiveError(`not a Nocket storage archive: format is ${JSON.stringify(value.format)}`);
	}
	if (value.version !== STORAGE_ARCHIVE_VERSION) {
		throw archiveError(
			`unsupported storage archive version ${JSON.stringify(value.version)} (expected ${STORAGE_ARCHIVE_VERSION})`,
		);
	}
	if (typeof value.name !== "string" || !STORAGE_NAME_PATTERN.test(value.name)) {
		throw archiveError(
			`storage archive has an invalid storage name: ${JSON.stringify(value.name)}`,
		);
	}
	if (typeof value.base !== "string" || !BASES.includes(value.base as TemplateBase)) {
		throw archiveError(
			`storage archive has an invalid storage base: ${JSON.stringify(value.base)}`,
		);
	}
	const base = value.base as TemplateBase;
	if (value.template !== expectedTemplate(base)) {
		throw archiveError(
			`storage archive template ${JSON.stringify(value.template)} does not match base ${JSON.stringify(base)}`,
		);
	}
	if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt))) {
		throw archiveError(
			`storage archive has an invalid createdAt value: ${JSON.stringify(value.createdAt)}`,
		);
	}
	if (typeof value.engine !== "string" || value.engine.length === 0 || value.engine.length > 128) {
		throw archiveError("storage archive header has an invalid engine version");
	}
	if (!isRecord(value.disk)) {
		throw archiveError("storage archive header is missing its disk descriptor");
	}
	const disk = value.disk;
	rejectUnknownKeys(disk, DISK_KEYS, "disk descriptor");
	if (disk.format !== "kwsparse+gzip") {
		throw archiveError(
			`unsupported storage archive disk format ${JSON.stringify(disk.format)} (expected "kwsparse+gzip")`,
		);
	}
	if (disk.blockSize !== STORAGE_ARCHIVE_BLOCK_SIZE) {
		throw archiveError(
			`storage archive block size must be ${STORAGE_ARCHIVE_BLOCK_SIZE} (got ${JSON.stringify(disk.blockSize)})`,
		);
	}
	const size = disk.size;
	if (
		typeof size !== "number" ||
		!Number.isSafeInteger(size) ||
		size <= 0 ||
		size > STORAGE_ARCHIVE_MAX_DISK_SIZE ||
		size % STORAGE_ARCHIVE_BLOCK_SIZE !== 0
	) {
		throw archiveError(`storage archive has an invalid disk size: ${JSON.stringify(size)}`);
	}
	const blocks = disk.blocks;
	const maxBlocks = size / STORAGE_ARCHIVE_BLOCK_SIZE;
	if (
		typeof blocks !== "number" ||
		!Number.isSafeInteger(blocks) ||
		blocks < 0 ||
		blocks > maxBlocks
	) {
		throw archiveError(`storage archive has an invalid block count: ${JSON.stringify(blocks)}`);
	}
	if (typeof disk.sha256 !== "string" || !SHA256_HEX.test(disk.sha256)) {
		throw archiveError("storage archive disk sha256 must be 64 lowercase hexadecimal characters");
	}
	return {
		format: STORAGE_ARCHIVE_FORMAT,
		version: STORAGE_ARCHIVE_VERSION,
		name: value.name,
		base,
		template: expectedTemplate(base),
		createdAt: value.createdAt,
		engine: value.engine,
		disk: {
			format: "kwsparse+gzip",
			size,
			blockSize: STORAGE_ARCHIVE_BLOCK_SIZE,
			blocks,
			sha256: disk.sha256,
		},
	};
}

/** Canonical one-line JSON for an archive header (validates first). */
export function serializeStorageArchiveHeader(header: StorageArchiveHeader): string {
	const valid = validateStorageArchiveHeader(header);
	return JSON.stringify(valid);
}

/** Parse a header JSON line; throws `E_STORAGE` on malformed JSON or fields. */
export function parseStorageArchiveHeader(json: string): StorageArchiveHeader {
	if (json.length > STORAGE_ARCHIVE_MAX_HEADER_BYTES) {
		throw archiveError(
			`storage archive header is larger than ${STORAGE_ARCHIVE_MAX_HEADER_BYTES} bytes`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch (error) {
		throw archiveError("storage archive header is not valid JSON", error);
	}
	return validateStorageArchiveHeader(parsed);
}

/** UTF-8 bytes of the magic line plus the canonical header line. */
export function encodeStorageArchiveHeader(header: StorageArchiveHeader): Uint8Array {
	const text = `${STORAGE_ARCHIVE_MAGIC}\n${serializeStorageArchiveHeader(header)}\n`;
	return new TextEncoder().encode(text);
}
