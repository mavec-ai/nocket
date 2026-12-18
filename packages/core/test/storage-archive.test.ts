import assert from "node:assert/strict";
import { test } from "node:test";
import { MachineError } from "../src/errors.ts";
import {
	encodeStorageArchiveHeader,
	parseStorageArchiveHeader,
	STORAGE_ARCHIVE_MAGIC,
	serializeStorageArchiveHeader,
	validateStorageArchiveHeader,
} from "../src/storage-archive.ts";

const VALID = {
	format: "nocket-storage",
	version: 1,
	name: "work",
	base: "alpine",
	template: "@nocket/alpine",
	createdAt: "2026-12-19T01:02:03.000Z",
	engine: "0.3.0-261211-8c60aa6",
	disk: {
		format: "kwsparse+gzip",
		size: 4 * 1024 * 1024 * 1024,
		blockSize: 4096,
		blocks: 3,
		sha256: "a".repeat(64),
	},
} as const;

function rejectsWith(promise: () => unknown, pattern: RegExp): MachineError {
	let caught: unknown;
	try {
		promise();
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof MachineError, `expected MachineError, got ${String(caught)}`);
	assert.equal(caught.code, "E_STORAGE");
	assert.match(`${caught.message}\n${caught.hint ?? ""}`, pattern);
	return caught;
}

test("storage archive header validates, serializes canonically and parses back", () => {
	const header = validateStorageArchiveHeader(VALID);
	assert.deepEqual(header, VALID);
	const json = serializeStorageArchiveHeader(header);
	assert.equal(json.includes("\n"), false);
	assert.deepEqual(parseStorageArchiveHeader(json), VALID);
	const bytes = encodeStorageArchiveHeader(header);
	const [magic, line, ...rest] = new TextDecoder().decode(bytes).split("\n");
	assert.equal(magic, STORAGE_ARCHIVE_MAGIC);
	assert.equal(line, json);
	assert.deepEqual(rest, [""]);
});

test("storage archive header accepts base and custom template pairs", () => {
	for (const [base, template] of [
		["base", "@nocket/base"],
		["alpine", "@nocket/alpine"],
		["custom", "custom"],
	] as const) {
		const header = validateStorageArchiveHeader({
			...VALID,
			base,
			template,
			disk: { ...VALID.disk, blocks: 0 },
		});
		assert.equal(header.template, template);
	}
});

test("storage archive header rejects malformed JSON, oversized headers and unknown fields", () => {
	rejectsWith(() => parseStorageArchiveHeader("{not json"), /not valid JSON/);
	rejectsWith(() => parseStorageArchiveHeader(" ".repeat(17_000)), /larger than 16384 bytes/);
	rejectsWith(() => validateStorageArchiveHeader([]), /must be a JSON object/);
	rejectsWith(
		() => validateStorageArchiveHeader({ ...VALID, extra: true }),
		/unknown field "extra"/,
	);
	rejectsWith(
		() => validateStorageArchiveHeader({ ...VALID, disk: { ...VALID.disk, extra: 1 } }),
		/unknown field "extra"/,
	);
});

test("storage archive header validates version, metadata and disk descriptor fields", () => {
	const bad = (patch: Record<string, unknown>, pattern: RegExp) =>
		rejectsWith(() => validateStorageArchiveHeader({ ...VALID, ...patch }), pattern);
	bad({ format: "other" }, /not a Nocket storage archive/);
	bad({ version: 2 }, /unsupported storage archive version 2/);
	bad({ name: "../work" }, /invalid storage name/);
	bad({ name: "x".repeat(65) }, /invalid storage name/);
	bad({ base: "debian" }, /invalid storage base/);
	bad({ template: "@nocket/base" }, /does not match base/);
	bad({ createdAt: "not a date" }, /invalid createdAt/);
	bad({ engine: "" }, /invalid engine version/);
	bad({ engine: "x".repeat(129) }, /invalid engine version/);
	bad({ disk: null }, /missing its disk descriptor/);
	bad({ disk: { ...VALID.disk, format: "raw" } }, /unsupported storage archive disk format/);
	bad({ disk: { ...VALID.disk, blockSize: 512 } }, /block size must be 4096/);
	bad({ disk: { ...VALID.disk, size: 0 } }, /invalid disk size/);
	bad({ disk: { ...VALID.disk, size: 4097 } }, /invalid disk size/);
	bad({ disk: { ...VALID.disk, size: 17 * 1024 ** 3 } }, /invalid disk size/);
	bad({ disk: { ...VALID.disk, blocks: -1 } }, /invalid block count/);
	bad({ disk: { ...VALID.disk, blocks: 2 ** 31 } }, /invalid block count/);
	bad({ disk: { ...VALID.disk, sha256: "A".repeat(64) } }, /lowercase hexadecimal/);
	bad({ disk: { ...VALID.disk, sha256: "a".repeat(63) } }, /lowercase hexadecimal/);
});
