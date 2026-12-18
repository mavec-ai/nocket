import assert from "node:assert/strict";
import { test } from "node:test";
import { type Fs, type FsAttr, type FsFile, type FsSource, MemoryFs } from "unkernel";
import { MachineError } from "../src/errors.ts";
import { createFsApi, normalizeMounts } from "../src/fs.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function expectCode(fn: () => Promise<unknown>, code: string, pattern?: RegExp): Promise<void> {
	return fn().then(
		() => assert.fail(`expected rejection with ${code}`),
		(err: unknown) => {
			assert.ok(err instanceof MachineError, `expected MachineError, got ${String(err)}`);
			assert.equal(err.code, code, `message: ${err.message}`);
			if (pattern) assert.match(err.message, pattern);
		},
	);
}

test("normalizeMounts always provides /work as MemoryFs", () => {
	const { mounts, kernelMounts } = normalizeMounts(undefined);
	assert.ok(mounts.get("/work") instanceof MemoryFs);
	assert.equal(kernelMounts["/work"], mounts.get("/work"));
	assert.deepEqual([...mounts.keys()], ["/work"]);
});

test("normalizeMounts wraps plain trees and keeps Fs instances", () => {
	const mem = new MemoryFs({ "a.txt": "A" });
	const { mounts } = normalizeMounts({
		"/data": { "b.txt": "B", sub: { "c.txt": "C" } },
		"/shared": mem,
	});
	assert.equal(mounts.get("/data")?.constructor.name, "MemoryFs");
	assert.equal((mounts.get("/shared") as MemoryFs).readText("/a.txt"), "A");
	assert.equal(
		dec.decode(
			mounts.get("/data")?.constructor === MemoryFs
				? (mounts.get("/data") as MemoryFs).readFile("/sub/c.txt")
				: undefined,
		),
		"C",
	);
	assert.ok(mounts.has("/work"));
});

test("normalizeMounts rejects invalid mount maps and paths", () => {
	const bad: unknown[] = [
		[],
		{ work: {} },
		{ "/": {} },
		{ "/work": 42 },
		{ "/work": { getattr: 1 } },
	];
	for (const value of bad) {
		assert.throws(
			() => normalizeMounts(value as Record<string, FsSource>),
			(err: unknown) => err instanceof MachineError && err.code === "E_OPTION",
		);
	}
	assert.throws(
		() => normalizeMounts({ "/work": new MemoryFs(), "/work/": new MemoryFs() }),
		(err: unknown) => err instanceof MachineError && err.code === "E_OPTION",
	);
});

test("fs read, readText, write and list over MemoryFs", async () => {
	const { mounts } = normalizeMounts(undefined);
	const fs = createFsApi(mounts);

	await fs.write("/work/hello.txt", "hello");
	assert.deepEqual(await fs.read("/work/hello.txt"), enc.encode("hello"));
	assert.equal(await fs.readText("/work/hello.txt"), "hello");

	await fs.write("/work/hello.txt", enc.encode("replaced"));
	assert.equal(await fs.readText("/work/hello.txt"), "replaced");

	await fs.write("/work/a/b/c/note.txt", "deep");
	assert.equal(await fs.readText("/work/a/b/c/note.txt"), "deep");

	const entries = await fs.list("/work");
	assert.deepEqual(entries, [
		{ name: "a", type: "dir" },
		{ name: "hello.txt", type: "file" },
	]);
	assert.deepEqual(await fs.list("/work/a/b/c"), [{ name: "note.txt", type: "file" }]);
	assert.deepEqual(await fs.list("/work/a"), [{ name: "b", type: "dir" }]);
});

test("fs writes binary data larger than one chunk", async () => {
	const { mounts } = normalizeMounts(undefined);
	const fs = createFsApi(mounts);
	const bytes = new Uint8Array(1024 * 1024 + 123);
	for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
	await fs.write("/work/big.bin", bytes);
	const back = await fs.read("/work/big.bin");
	assert.equal(back.length, bytes.length);
	assert.equal(Buffer.compare(Buffer.from(back), Buffer.from(bytes)), 0);
});

test("fs errors map to typed MachineErrors", async () => {
	const { mounts } = normalizeMounts(undefined);
	const fs = createFsApi(mounts);
	await expectCode(() => fs.read("/work/missing.txt"), "E_NOT_FOUND", /missing\.txt/);
	await expectCode(() => fs.list("/work/missing"), "E_NOT_FOUND", /missing/);
	await fs.write("/work/file.txt", "x");
	await expectCode(() => fs.list("/work/file.txt"), "E_IO", /not a directory/);
	await expectCode(() => fs.read("/work"), "E_IO", /directory/);
	await expectCode(() => fs.read("relative/path"), "E_PATH");
	await expectCode(() => fs.read("/work/../etc/passwd"), "E_PATH");
	await expectCode(() => fs.read("/etc/passwd"), "E_PATH");
});

test("fs works with a custom read-only Fs and reports E_IO on write", async () => {
	const attr: FsAttr = { type: "dir", mode: 0o755 };
	const readOnly: Fs = {
		getattr(path) {
			if (path === "/") return attr;
			if (path === "/x.txt") return { type: "file", size: 3 };
			throw Object.assign(new Error("no such file"), { code: "ENOENT" });
		},
		readdir() {
			return [{ name: "x.txt", type: "file" }];
		},
		open(path) {
			if (path !== "/x.txt") throw Object.assign(new Error("nope"), { code: "ENOENT" });
			const file: FsFile = {
				read(offset, length) {
					return enc.encode("abc").slice(offset, offset + length);
				},
			};
			return file;
		},
	};
	const { mounts } = normalizeMounts({ "/ro": readOnly });
	const fs = createFsApi(mounts);
	assert.equal(await fs.readText("/ro/x.txt"), "abc");
	assert.deepEqual(await fs.list("/ro"), [{ name: "x.txt", type: "file" }]);
	await expectCode(() => fs.write("/ro/x.txt", "new"), "E_IO", /read-only/);
	await expectCode(() => fs.write("/ro/new.txt", "new"), "E_IO", /read-only/);
});

test("fs methods accept plain mounted trees", async () => {
	const { mounts } = normalizeMounts({ "/data": { "a.txt": "A" } });
	const fs = createFsApi(mounts);
	assert.equal(await fs.readText("/data/a.txt"), "A");
	await expectCode(() => fs.read("/data/b.txt"), "E_NOT_FOUND");
});

test("fs.write rejects invalid data before touching the filesystem", async () => {
	const { mounts } = normalizeMounts(undefined);
	const fs = createFsApi(mounts);
	await expectCode(
		() => fs.write("/work/file.txt", 42 as never),
		"E_OPTION",
		/string or Uint8Array/,
	);
	await expectCode(() => fs.write("/work/file.txt", null as never), "E_OPTION");
	await expectCode(() => fs.readText("/work/file.txt"), "E_NOT_FOUND");
});

test("read-only filesystems include a hint", async () => {
	const readOnly: Fs = {
		getattr(path) {
			if (path === "/") return { type: "dir", mode: 0o555 };
			if (path === "/x.txt") return { type: "file", size: 1 };
			throw Object.assign(new Error("nope"), { code: "ENOENT" });
		},
		readdir: () => [{ name: "x.txt", type: "file" }],
		open: () => ({ read: () => new Uint8Array([65]) }),
	};
	const { mounts } = normalizeMounts({ "/ro": readOnly });
	const fs = createFsApi(mounts);
	await fs.write("/ro/x.txt", "B").then(
		() => assert.fail("expected rejection"),
		(err: unknown) => {
			assert.ok(err instanceof MachineError);
			assert.equal(err.code, "E_IO");
			assert.match(err.hint ?? "", /does not allow/);
		},
	);
});
