import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { MachineError } from "@nocket/core";
import { kwsparseHeader } from "unkernel/node";
import {
	encodeStorageArchiveHeader,
	parseStorageArchiveHeader,
	STORAGE_ARCHIVE_BLOCK_SIZE,
	STORAGE_ARCHIVE_MAGIC,
} from "../../core/src/storage-archive.ts";
import {
	createNodeRuntime,
	exportStorage,
	importStorage,
	listStorages,
	removeStorage,
} from "../src/runtime.ts";
import { readStorageArchiveHeader } from "../src/storage-archive.ts";

const DISK_SIZE = 4 * 1024 * 1024 * 1024;
const MARKER_OFFSET = 1024 * 1024 * 1024 + 8192;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "nocket-storage-test-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function rejectsWith(promise: Promise<unknown>, code: string, pattern?: RegExp) {
	let caught: unknown;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof MachineError, `expected MachineError, got ${String(caught)}`);
	assert.equal(caught.code, code, `message: ${caught.message}`);
	if (pattern !== undefined) {
		assert.match(`${caught.message}\n${caught.hint ?? ""}`, pattern);
	}
	return caught;
}

async function createStorage(cacheDir: string, name: string): Promise<void> {
	const runtime = createNodeRuntime({ cacheDir });
	assert.ok(runtime.storage);
	const lease = await runtime.storage.open(name, { base: "base", template: "@nocket/base" });
	await lease.release();
}

async function writeMarker(cacheDir: string, name: string, marker: Buffer): Promise<void> {
	const image = join(cacheDir, "storage", `${name}.img`);
	const handle = await open(image, "r+");
	try {
		await handle.write(marker, 0, marker.length, MARKER_OFFSET);
	} finally {
		await handle.close();
	}
}

async function readMarker(cacheDir: string, name: string, length: number): Promise<Buffer> {
	const image = join(cacheDir, "storage", `${name}.img`);
	const handle = await open(image, "r");
	try {
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, MARKER_OFFSET);
		assert.equal(bytesRead, length);
		return buffer;
	} finally {
		await handle.close();
	}
}

function sha256Hex(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function flipLastByte(bytes: Buffer): Buffer {
	const copy = Buffer.from(bytes);
	const index = copy.length - 1;
	copy[index] = (copy[index] ?? 0) ^ 0xff;
	return copy;
}

function buildArchive(options: {
	name?: string;
	body: Buffer;
	compressed?: Buffer;
	sha256?: string;
	size?: number;
	blocks?: number;
}): Buffer {
	const compressed = options.compressed ?? gzipSync(options.body);
	const header = {
		format: "nocket-storage",
		version: 1,
		name: options.name ?? "crafted",
		base: "base",
		template: "@nocket/base",
		createdAt: "2026-12-19T01:02:03.000Z",
		engine: "0.3.0-261211-8c60aa6",
		disk: {
			format: "kwsparse+gzip",
			size: options.size ?? 4096,
			blockSize: 4096,
			blocks: options.blocks ?? 1,
			sha256: options.sha256 ?? sha256Hex(compressed),
		},
	};
	return Buffer.concat([Buffer.from(encodeStorageArchiveHeader(header as never)), compressed]);
}

test("list, export, remove and import round-trip a sparse storage", async () => {
	await withTempDir(async (cacheDir) => {
		await createStorage(cacheDir, "work");
		const marker = Buffer.alloc(4096);
		marker.fill(0x5a);
		await writeMarker(cacheDir, "work", marker);

		const listed = await listStorages({ cacheDir });
		assert.equal(listed.length, 1);
		const entry = listed[0];
		assert.ok(entry);
		assert.equal(entry.name, "work");
		assert.equal(entry.status, "ready");
		assert.equal(entry.base, "base");
		assert.equal(entry.template, "@nocket/base");
		assert.equal(entry.sizeBytes, DISK_SIZE);
		assert.ok((entry.allocatedBytes ?? 0) > 0);
		assert.ok((entry.allocatedBytes ?? 0) < DISK_SIZE);

		const archivePath = join(cacheDir, "work.nocket");
		const exported = await exportStorage("work", archivePath, { cacheDir });
		assert.equal(exported.name, "work");
		assert.equal(exported.path, archivePath);
		assert.equal(exported.diskSize, DISK_SIZE);
		assert.ok(exported.blocks > 0);
		assert.equal(exported.bytes, (await stat(archivePath)).size);

		const archiveBytes = await readFile(archivePath);
		const headerEnd = archiveBytes.indexOf(0x0a, archiveBytes.indexOf(0x0a) + 1) + 1;
		assert.equal(
			exported.bodyBytes,
			exported.bytes - headerEnd,
			"bodyBytes must equal the bytes after the header lines",
		);
		const parsed = await readStorageArchiveHeader(archivePath);
		assert.equal(parsed.header.name, "work");
		assert.equal(parsed.header.base, "base");
		assert.equal(parsed.header.template, "@nocket/base");
		assert.equal(parsed.header.createdAt, entry.createdAt);
		assert.equal(parsed.header.engine, "0.3.0-261211-8c60aa6");
		assert.equal(parsed.header.disk.size, DISK_SIZE);
		assert.equal(parsed.header.disk.blocks, exported.blocks);
		assert.equal(parsed.header.disk.sha256, exported.sha256);
		const bytes = await readFile(archivePath);
		assert.equal(bytes.subarray(0, STORAGE_ARCHIVE_MAGIC.length).toString(), STORAGE_ARCHIVE_MAGIC);
		assert.equal(bytes[STORAGE_ARCHIVE_MAGIC.length], 0x0a);

		const removed = await removeStorage("work", { cacheDir });
		assert.equal(removed.name, "work");
		assert.deepEqual([...removed.removed].sort(), ["work.img", "work.json"]);
		assert.deepEqual(await listStorages({ cacheDir }), []);
		await rejectsWith(removeStorage("work", { cacheDir }), "E_STORAGE", /does not exist/);

		const imported = await importStorage(archivePath, { cacheDir });
		assert.equal(imported.name, "work");
		assert.equal(imported.replaced, false);
		assert.equal(imported.blocks, exported.blocks);
		assert.equal(imported.diskSize, DISK_SIZE);
		assert.equal(imported.createdAt, entry.createdAt);
		const importedStats = await stat(join(cacheDir, "storage", "work.img"));
		assert.equal(importedStats.size, DISK_SIZE);
		assert.ok((importedStats.blocks ?? 0) * 512 < DISK_SIZE, "imported image must stay sparse");
		assert.deepEqual(await readMarker(cacheDir, "work", marker.length), marker);
		const afterImport = await listStorages({ cacheDir });
		assert.equal(afterImport.length, 1);
		const importedEntry = afterImport[0];
		assert.ok(importedEntry);
		assert.equal(importedEntry.status, "ready");
		assert.equal(importedEntry.template, "@nocket/base");

		// Import under another name and refuse to overwrite without force.
		const copy = await importStorage(archivePath, { cacheDir, name: "copy" });
		assert.equal(copy.name, "copy");
		const copyMeta = JSON.parse(
			await readFile(join(cacheDir, "storage", "copy.json"), "utf8"),
		) as Record<string, unknown>;
		assert.equal(copyMeta.name, "copy");
		assert.equal(copyMeta.createdAt, entry.createdAt);
		await rejectsWith(
			importStorage(archivePath, { cacheDir, name: "copy" }),
			"E_STORAGE",
			/already exists.*--force/s,
		);
		await writeMarker(cacheDir, "copy", Buffer.alloc(4096, 0x11));
		const replaced = await importStorage(archivePath, { cacheDir, name: "copy", force: true });
		assert.equal(replaced.replaced, true);
		assert.deepEqual(await readMarker(cacheDir, "copy", marker.length), marker);
		assert.deepEqual(
			(await listStorages({ cacheDir })).map((item) => item.name),
			["copy", "work"],
		);
	});
});

test("storage commands refuse live locks and report in-use status", async () => {
	await withTempDir(async (cacheDir) => {
		const runtime = createNodeRuntime({ cacheDir });
		assert.ok(runtime.storage);
		const lease = await runtime.storage.open("busy", { base: "base", template: "@nocket/base" });
		try {
			const listed = await listStorages({ cacheDir });
			const busy = listed[0];
			assert.ok(busy);
			assert.equal(busy.name, "busy");
			assert.equal(busy.status, "in-use");
			assert.equal(busy.pid, process.pid);
			await rejectsWith(removeStorage("busy", { cacheDir }), "E_STORAGE", /in use by process/);
			await rejectsWith(
				exportStorage("busy", join(cacheDir, "busy.nocket"), { cacheDir }),
				"E_STORAGE",
				/in use by process/,
			);
			await rejectsWith(
				importStorage(join(cacheDir, "missing.nocket"), { cacheDir, name: "busy", force: true }),
				"E_STORAGE",
				/not found/,
			);
		} finally {
			await lease.release();
		}
		const released = await listStorages({ cacheDir });
		const idle = released[0];
		assert.ok(idle);
		assert.equal(idle.status, "ready");
		assert.equal(idle.pid, undefined);
	});
});

test("list reports corrupt, orphan and missing-disk storages; remove cleans them", async () => {
	await withTempDir(async (cacheDir) => {
		const dir = join(cacheDir, "storage");
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "corrupt.json"), "{bad json");
		await writeFile(join(dir, "corrupt.img"), Buffer.from("not a disk"));
		await writeFile(join(dir, "orphan.img"), Buffer.alloc(4096));
		await writeFile(
			join(dir, "missing.json"),
			JSON.stringify({
				version: 1,
				name: "missing",
				base: "alpine",
				template: "@nocket/alpine",
				createdAt: "2026-12-19T00:00:00.000Z",
			}),
		);
		await writeFile(join(dir, "sidecar.img"), Buffer.alloc(4096));
		await writeFile(
			join(dir, "sidecar.json"),
			JSON.stringify({
				version: 1,
				name: "sidecar",
				base: "base",
				template: "@nocket/base",
				createdAt: "2026-12-19T00:00:00.000Z",
			}),
		);
		await writeFile(join(dir, "sidecar.img.kwsnap"), "{}");
		await writeFile(join(dir, "ignore.txt"), "unrelated");

		const listed = await listStorages({ cacheDir });
		assert.deepEqual(
			listed.map((item) => [item.name, item.status]),
			[
				["corrupt", "corrupt"],
				["missing", "missing-disk"],
				["orphan", "orphan"],
				["sidecar", "ready"],
			],
		);
		const [corruptEntry, missingEntry, orphanEntry] = listed;
		assert.ok(corruptEntry && missingEntry && orphanEntry);
		assert.match(corruptEntry.detail ?? "", /corrupt/);
		assert.match(missingEntry.detail ?? "", /no disk image/);
		assert.match(orphanEntry.detail ?? "", /no metadata/);

		await rejectsWith(
			exportStorage("corrupt", join(cacheDir, "c.nocket"), { cacheDir }),
			"E_STORAGE",
			/corrupt/,
		);
		await rejectsWith(
			exportStorage("orphan", join(cacheDir, "o.nocket"), { cacheDir }),
			"E_STORAGE",
			/no metadata/,
		);
		await rejectsWith(
			exportStorage("missing", join(cacheDir, "m.nocket"), { cacheDir }),
			"E_STORAGE",
			/missing its disk/,
		);

		const removed = await removeStorage("sidecar", { cacheDir });
		assert.deepEqual([...removed.removed].sort(), [
			"sidecar.img",
			"sidecar.img.kwsnap",
			"sidecar.json",
		]);
		await removeStorage("corrupt", { cacheDir });
		await removeStorage("orphan", { cacheDir });
		await removeStorage("missing", { cacheDir });
		assert.deepEqual(await listStorages({ cacheDir }), []);
		assert.deepEqual(await readdir(dir), ["ignore.txt"]);
	});
});

test("export refuses to overwrite its own storage files and missing targets", async () => {
	await withTempDir(async (cacheDir) => {
		await rejectsWith(
			exportStorage("nope", join(cacheDir, "x.nocket"), { cacheDir }),
			"E_STORAGE",
			/does not exist/,
		);
		await rejectsWith(removeStorage("nope", { cacheDir }), "E_STORAGE", /does not exist/);
		await createStorage(cacheDir, "work");
		const image = join(cacheDir, "storage", "work.img");
		await rejectsWith(
			exportStorage("work", image, { cacheDir }),
			"E_STORAGE",
			/over its own storage files/,
		);
		await rejectsWith(
			exportStorage("work", join(cacheDir, "missing-dir", "work.nocket"), { cacheDir }),
			"E_STORAGE",
			/cannot export storage archive/,
		);
	});
});

test("import rejects malformed, truncated, modified and invalid kwsparse archives without leftovers", async () => {
	await withTempDir(async (cacheDir) => {
		const dir = join(cacheDir, "storage");
		const checkNoLeftovers = async (name: string) => {
			const listed = await listStorages({ cacheDir });
			assert.equal(
				listed.some((item) => item.name === name),
				false,
				`${name} was created`,
			);
			let entries: string[] = [];
			try {
				entries = await readdir(dir);
			} catch {
				entries = [];
			}
			assert.equal(
				entries.some((entry) => entry.includes(".import.")),
				false,
				"import temp left behind",
			);
			assert.equal(entries.includes(`${name}.json`), false);
			assert.equal(entries.includes(`${name}.img`), false);
		};

		const wrongMagic = join(cacheDir, "wrong-magic.nocket");
		await writeFile(wrongMagic, "not a nocket archive\n");
		await rejectsWith(
			importStorage(wrongMagic, { cacheDir, name: "a" }),
			"E_STORAGE",
			/missing or wrong magic/,
		);
		await checkNoLeftovers("a");

		await rejectsWith(
			importStorage(join(cacheDir, "missing.nocket"), { cacheDir, name: "a" }),
			"E_STORAGE",
			/not found/,
		);

		const goodBody = Buffer.concat([
			Buffer.from(kwsparseHeader(4096, STORAGE_ARCHIVE_BLOCK_SIZE, [0])),
			Buffer.alloc(4096, 0x42),
		]);
		const goodArchive = join(cacheDir, "good.nocket");
		await writeFile(
			goodArchive,
			buildArchive({ name: "good", body: goodBody, size: 4096, blocks: 1 }),
		);
		const importedGood = await importStorage(goodArchive, { cacheDir });
		assert.equal(importedGood.name, "good");
		assert.equal(importedGood.blocks, 1);
		assert.equal((await stat(join(dir, "good.img"))).size, 4096);
		await removeStorage("good", { cacheDir });

		const cases: { name: string; bytes: Buffer; pattern: RegExp }[] = [];
		const good = await readFile(goodArchive);
		cases.push({
			name: "trunc",
			bytes: good.subarray(0, good.length - 8),
			pattern: /checksum|gzip|truncated|import/i,
		});
		cases.push({
			name: "modified",
			bytes: flipLastByte(good),
			pattern: /checksum|gzip|import/i,
		});
		cases.push({
			name: "badsha",
			bytes: buildArchive({
				name: "badsha",
				body: goodBody,
				size: 4096,
				blocks: 1,
				sha256: "0".repeat(64),
			}),
			pattern: /checksum mismatch/,
		});
		cases.push({
			name: "wrongsize",
			bytes: buildArchive({
				name: "wrongsize",
				body: Buffer.concat([
					Buffer.from(kwsparseHeader(4096, 4096, [0])),
					Buffer.alloc(4096, 0x42),
				]),
				size: 8192,
				blocks: 1,
			}),
			pattern: /disk size mismatch/,
		});
		cases.push({
			name: "wrongcount",
			bytes: buildArchive({
				name: "wrongcount",
				body: Buffer.concat([
					Buffer.from(kwsparseHeader(8192, 4096, [0])),
					Buffer.alloc(4096, 0x42),
				]),
				size: 8192,
				blocks: 2,
			}),
			pattern: /block count mismatch/,
		});
		cases.push({
			name: "zeroblock",
			bytes: buildArchive({
				name: "zeroblock",
				body: Buffer.concat([Buffer.from(kwsparseHeader(4096, 4096, [0])), Buffer.alloc(4096)]),
				size: 4096,
				blocks: 1,
			}),
			pattern: /all-zero block/,
		});
		cases.push({
			name: "trailing",
			bytes: buildArchive({
				name: "trailing",
				body: Buffer.concat([Buffer.from(kwsparseHeader(4096, 4096, [])), Buffer.from("x")]),
				size: 4096,
				blocks: 0,
			}),
			pattern: /trailing bytes/,
		});
		cases.push({
			name: "badkwmagic",
			bytes: buildArchive({
				name: "badkwmagic",
				body: Buffer.concat([Buffer.alloc(24, 0x41), Buffer.alloc(4096, 0x42)]),
				size: 4096,
				blocks: 1,
			}),
			pattern: /not a kwsparse/,
		});
		const badHeaderJson = join(cacheDir, "bad-header.nocket");
		await writeFile(badHeaderJson, `${STORAGE_ARCHIVE_MAGIC}\n{"format":"nocket-storage"}\nbody`);
		cases.push({
			name: "badheader",
			bytes: await readFile(badHeaderJson),
			pattern: /storage archive|not a Nocket/i,
		});

		for (const testCase of cases) {
			const path = join(cacheDir, `${testCase.name}.nocket`);
			await writeFile(path, testCase.bytes);
			await rejectsWith(
				importStorage(path, { cacheDir, name: testCase.name }),
				"E_STORAGE",
				testCase.pattern,
			);
			await checkNoLeftovers(testCase.name);
		}
	});
});

test("failed forced import leaves the existing storage intact", async () => {
	await withTempDir(async (cacheDir) => {
		await createStorage(cacheDir, "keep");
		const marker = Buffer.alloc(4096, 0x77);
		await writeMarker(cacheDir, "keep", marker);
		const metaBefore = await readFile(join(cacheDir, "storage", "keep.json"), "utf8");

		const archive = join(cacheDir, "broken.nocket");
		const body = Buffer.concat([
			Buffer.from(kwsparseHeader(4096, 4096, [0])),
			Buffer.alloc(4096, 0x42),
		]);
		const valid = buildArchive({ name: "keep", body, size: 4096, blocks: 1 });
		await writeFile(archive, flipLastByte(valid));
		await rejectsWith(
			importStorage(archive, { cacheDir, name: "keep", force: true }),
			"E_STORAGE",
			/checksum|gzip|import/i,
		);
		assert.equal(await readFile(join(cacheDir, "storage", "keep.json"), "utf8"), metaBefore);
		assert.deepEqual(await readMarker(cacheDir, "keep", marker.length), marker);
		const listed = await listStorages({ cacheDir });
		assert.equal(listed.length, 1);
		assert.equal(listed[0]?.status, "ready");
		const entries = await readdir(join(cacheDir, "storage"));
		assert.equal(
			entries.some((entry) => entry.includes(".import.")),
			false,
		);
		assert.equal(
			entries.some((entry) => entry.includes(".bak")),
			false,
		);
	});
});

test("storage archive header parser is exported consistently", async () => {
	await withTempDir(async (cacheDir) => {
		await createStorage(cacheDir, "work");
		const archivePath = join(cacheDir, "work.nocket");
		await exportStorage("work", archivePath, { cacheDir });
		const text = await readFile(archivePath);
		const secondNewline = text.indexOf(0x0a, text.indexOf(0x0a) + 1);
		const header = parseStorageArchiveHeader(
			text.subarray(text.indexOf(0x0a) + 1, secondNewline).toString("utf8"),
		);
		assert.equal(header.name, "work");
		assert.equal(header.disk.blockSize, STORAGE_ARCHIVE_BLOCK_SIZE);
	});
});
