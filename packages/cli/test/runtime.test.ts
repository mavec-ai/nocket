import assert from "node:assert/strict";
import { mkdtemp, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MachineError } from "@vmly/core";
import { createNodeRuntime, resolveCacheDir } from "../src/runtime.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "vmly-test-"));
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

test("resolveCacheDir honors VMLY_CACHE_DIR, XDG_CACHE_HOME and falls back to ~/.cache/vmly", () => {
	assert.equal(resolveCacheDir({ VMLY_CACHE_DIR: "/custom/cache" }, "/home/u"), "/custom/cache");
	assert.equal(
		resolveCacheDir({ VMLY_CACHE_DIR: "relative/dir" }, "/home/u"),
		join(process.cwd(), "relative/dir"),
	);
	assert.equal(resolveCacheDir({ XDG_CACHE_HOME: "/xdg" }, "/home/u"), "/xdg/vmly");
	assert.equal(resolveCacheDir({}, "/home/u"), "/home/u/.cache/vmly");
	assert.equal(resolveCacheDir({ VMLY_CACHE_DIR: "  " }, "/home/u"), "/home/u/.cache/vmly");
});

test("node runtime exposes the package and engine versions and its capabilities", () => {
	const runtime = createNodeRuntime();
	assert.equal(runtime.name, "node");
	assert.equal(runtime.version, "0.1.0");
	assert.equal(runtime.engineVersion, "0.3.0-261211-8c60aa6");
	assert.deepEqual(runtime.supports, {
		storage: true,
		snapshotTemplates: true,
		hostEndpoints: true,
	});
	assert.equal(typeof runtime.checkSupport, "function");
	assert.equal(typeof runtime.createKernel, "function");
	assert.equal(typeof runtime.defaultNet, "function");
	assert.equal(typeof runtime.createEndpoint, "function");
	assert.ok(runtime.storage !== undefined);
	const backend = runtime.defaultNet?.();
	assert.equal(typeof backend?.connect, "function");
	assert.equal(typeof backend?.lookup, "function");
	backend?.close?.();
});

test("node runtime checkSupport reports JSPI available on this Node", async () => {
	const runtime = createNodeRuntime();
	const report = await runtime.checkSupport();
	assert.equal(report.ok, true, report.problems.join("; "));
	assert.equal(report.jspi, true);
});

test("templateSnapshot stores bytes atomically under templates/<engine>/<key>.snapshot", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		assert.equal(runtime.cacheDir?.(), cache);
		assert.equal(await runtime.templateSnapshot.get("python-node-abc"), undefined);

		const bytes = new Uint8Array([1, 2, 3, 4]);
		await runtime.templateSnapshot.put("python-node-abc", bytes);
		const file = join(cache, "templates", runtime.engineVersion, "python-node-abc.snapshot");
		assert.deepEqual(new Uint8Array(await readFile(file)), bytes);
		assert.deepEqual(await runtime.templateSnapshot.get("python-node-abc"), bytes);

		const updated = new Uint8Array([9, 9]);
		await runtime.templateSnapshot.put("python-node-abc", updated);
		assert.deepEqual(await runtime.templateSnapshot.get("python-node-abc"), updated);

		const entries = await readdir(join(cache, "templates", runtime.engineVersion));
		assert.deepEqual(entries, ["python-node-abc.snapshot"], "no temp files are left behind");
	});
});

test("templateSnapshot rejects unsafe keys", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		for (const key of ["../escape", "a/b", "", "..", "a b"]) {
			await rejectsWith(runtime.templateSnapshot.get(key), "E_OPTION");
			await rejectsWith(runtime.templateSnapshot.put(key, new Uint8Array([1])), "E_OPTION");
		}
	});
});

test("storage.prepare creates a sparse 4 GiB data disk once and reuses it", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const first = await storage.prepare("work");
		const image = join(cache, "storage", "work.img");
		assert.deepEqual(first.disks, [{ kind: "file", path: image }]);
		const info = await stat(image);
		assert.equal(info.size, 4 * 1024 * 1024 * 1024);
		assert.equal(info.isFile(), true);

		const readHead = async (): Promise<Uint8Array> => {
			const handle = await open(image, "r");
			try {
				const buffer = new Uint8Array(64);
				await handle.read(buffer, 0, buffer.length, 0);
				return buffer;
			} finally {
				await handle.close();
			}
		};
		const before = await readHead();
		const second = await storage.prepare("work");
		assert.deepEqual(second.disks, [{ kind: "file", path: image }]);
		assert.deepEqual(await readHead(), before);
	});
});

test("storage.prepare handles concurrent creation and validates names", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const [a, b] = await Promise.all([storage.prepare("racer"), storage.prepare("racer")]);
		assert.deepEqual(a.disks, b.disks);
		const info = await stat(join(cache, "storage", "racer.img"));
		assert.equal(info.size, 4 * 1024 * 1024 * 1024);

		await rejectsWith(storage.prepare("../escape"), "E_OPTION");
		await rejectsWith(storage.prepare("bad name"), "E_OPTION");
	});
});
