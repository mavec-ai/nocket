import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MachineError } from "@nocket/core";
import packageJson from "../package.json" with { type: "json" };
import { createNodeRuntime, resolveCacheDir } from "../src/runtime.ts";

const DEAD_PID = 2_147_483_646;
const RUNTIME_URL = new URL("../src/runtime.ts", import.meta.url).href;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "nocket-test-"));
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

const ALPINE = { base: "alpine", template: "@nocket/alpine" } as const;
const BASE = { base: "base", template: "@nocket/base" } as const;
const CUSTOM = { base: "custom", template: "custom" } as const;

test("resolveCacheDir honors NOCKET_CACHE_DIR, XDG_CACHE_HOME and falls back to ~/.cache/nocket", () => {
	assert.equal(resolveCacheDir({ NOCKET_CACHE_DIR: "/custom/cache" }, "/home/u"), "/custom/cache");
	assert.equal(
		resolveCacheDir({ NOCKET_CACHE_DIR: "relative/dir" }, "/home/u"),
		join(process.cwd(), "relative/dir"),
	);
	assert.equal(resolveCacheDir({ XDG_CACHE_HOME: "/xdg" }, "/home/u"), "/xdg/nocket");
	assert.equal(resolveCacheDir({}, "/home/u"), "/home/u/.cache/nocket");
	assert.equal(resolveCacheDir({ NOCKET_CACHE_DIR: "  " }, "/home/u"), "/home/u/.cache/nocket");
});

test("node runtime exposes versions, capabilities and template helpers", () => {
	const runtime = createNodeRuntime();
	assert.equal(runtime.name, "node");
	assert.equal(runtime.version, packageJson.version);
	assert.equal(runtime.engineVersion, "0.3.0-261211-8c60aa6");
	assert.deepEqual(runtime.supports, { storage: true, hostEndpoints: true });
	assert.equal(typeof runtime.checkSupport, "function");
	assert.equal(typeof runtime.createKernel, "function");
	assert.equal(typeof runtime.defaultNet, "function");
	assert.equal(typeof runtime.createEndpoint, "function");
	assert.equal(typeof runtime.templateInstalled, "function");
	assert.equal(typeof runtime.installTemplate, "function");
	assert.equal(typeof runtime.removeTemplate, "function");
	assert.ok(runtime.storage !== undefined);
	assert.equal(typeof runtime.storage.inspect, "function");
	assert.equal(typeof runtime.storage.open, "function");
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

// ---------------------------------------------------------------------------
// Persistent storage: metadata, locks, leases
// ---------------------------------------------------------------------------

test("storage.open creates a sparse image, metadata and a lock; release cleans the lock", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		assert.equal(await storage.inspect("work"), undefined);
		const storageDir = join(cache, "storage");
		const image = join(storageDir, "work.img");
		const metaPath = join(storageDir, "work.json");
		const lockPath = join(storageDir, "work.lock");

		const lease = await storage.open("work", ALPINE);
		assert.deepEqual(lease.disks, [{ kind: "file", path: image }]);
		assert.deepEqual(lease.info, { name: "work", base: "alpine", template: "@nocket/alpine" });
		const info = await stat(image);
		assert.equal(info.size, 4 * 1024 * 1024 * 1024);
		assert.equal(info.isFile(), true);
		const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
		assert.equal(meta.version, 1);
		assert.equal(meta.name, "work");
		assert.equal(meta.base, "alpine");
		assert.equal(meta.template, "@nocket/alpine");
		assert.equal(typeof meta.createdAt, "string");
		const lock = JSON.parse(await readFile(lockPath, "utf8")) as Record<string, unknown>;
		assert.equal(lock.pid, process.pid);
		assert.equal(typeof lock.token, "string");
		assert.deepEqual(await readdir(storageDir).then((names) => names.sort()), [
			"work.img",
			"work.json",
			"work.lock",
		]);

		await lease.release();
		await lease.release();
		await assert.rejects(stat(lockPath), { code: "ENOENT" });
		assert.deepEqual(await storage.inspect("work"), {
			name: "work",
			base: "alpine",
			template: "@nocket/alpine",
		});
		await assert.rejects(stat(lockPath), { code: "ENOENT" });

		const again = await storage.open("work", ALPINE);
		assert.deepEqual(again.info, lease.info);
		assert.equal(await stat(lockPath).then(() => true), true);
		await again.release();
	});
});

test("storage.open rejects a different base or template for an existing storage", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const lease = await storage.open("work", ALPINE);
		await lease.release();

		const error = await rejectsWith(
			storage.open("work", BASE),
			"E_STORAGE",
			/belongs to @nocket\/alpine/,
		);
		assert.match(error.hint ?? "", /Boot with @nocket\/alpine, or use another storage name/);
		await assert.rejects(stat(join(cache, "storage", "work.lock")), { code: "ENOENT" });

		await rejectsWith(storage.open("work", CUSTOM), "E_STORAGE", /belongs to @nocket\/alpine/);
	});
});

test("storage.open rejects when the storage is already in use (same process)", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const lease = await storage.open("work", ALPINE);
		const error = await rejectsWith(
			storage.open("work", ALPINE),
			"E_STORAGE",
			/in use by process \d+/,
		);
		assert.match(error.hint ?? "", /another storage name/);
		await lease.release();
		const second = await storage.open("work", ALPINE);
		await second.release();
	});
});

test("storage.open serializes concurrent creation: exactly one caller wins", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const results = await Promise.allSettled([
			storage.open("racer", ALPINE),
			storage.open("racer", ALPINE),
		]);
		const fulfilled = results.filter((result) => result.status === "fulfilled");
		const rejected = results.filter((result) => result.status === "rejected");
		assert.equal(fulfilled.length, 1);
		assert.equal(rejected.length, 1);
		const reason = (rejected[0] as PromiseRejectedResult).reason;
		assert.ok(reason instanceof MachineError);
		assert.equal(reason.code, "E_STORAGE");
		const winner = (
			fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof storage.open>>>
		).value;
		await winner.release();
		const after = await storage.open("racer", ALPINE);
		await after.release();
	});
});

test("storage.open reclaims stale locks from dead processes and unreadable lock files", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const dir = join(cache, "storage");
		await mkdir(dir, { recursive: true });
		const lockPath = join(dir, "work.lock");

		await writeFile(lockPath, JSON.stringify({ pid: DEAD_PID, token: "old", createdAt: "then" }));
		const lease = await storage.open("work", BASE);
		const lock = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number; token: string };
		assert.equal(lock.pid, process.pid);
		assert.notEqual(lock.token, "old");
		await lease.release();

		await writeFile(lockPath, "not json at all");
		const second = await storage.open("work", BASE);
		assert.equal(
			(JSON.parse(await readFile(lockPath, "utf8")) as { pid: number }).pid,
			process.pid,
		);
		await second.release();
	});
});

test("concurrent opens reclaiming a stale lock produce exactly one winner", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const dir = join(cache, "storage");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "work.lock"),
			JSON.stringify({ pid: DEAD_PID, token: "old", createdAt: "then" }),
		);
		const results = await Promise.allSettled([
			storage.open("work", ALPINE),
			storage.open("work", ALPINE),
			storage.open("work", ALPINE),
		]);
		const fulfilled = results.filter((result) => result.status === "fulfilled");
		const rejected = results.filter((result) => result.status === "rejected");
		assert.equal(fulfilled.length, 1);
		assert.equal(rejected.length, 2);
		for (const result of rejected) {
			const reason = (result as PromiseRejectedResult).reason;
			assert.ok(reason instanceof MachineError, `expected MachineError, got ${String(reason)}`);
			assert.equal(reason.code, "E_STORAGE");
		}
		const winner = (
			fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof storage.open>>>
		).value;
		const lock = JSON.parse(await readFile(join(dir, "work.lock"), "utf8")) as { pid: number };
		assert.equal(lock.pid, process.pid);
		await assert.rejects(stat(join(dir, ".work.lock.claim")), { code: "ENOENT" });
		await winner.release();
		await assert.rejects(stat(join(dir, "work.lock")), { code: "ENOENT" });
	});
});

test("storage.open recovers a stale reclaim claim left by a dead process", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const dir = join(cache, "storage");
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "work.lock"), JSON.stringify({ pid: DEAD_PID, token: "old" }));
		await writeFile(
			join(dir, ".work.lock.claim"),
			JSON.stringify({ pid: DEAD_PID, token: "old-claim", createdAt: "then" }),
		);
		const lease = await storage.open("work", BASE);
		const lock = JSON.parse(await readFile(join(dir, "work.lock"), "utf8")) as { pid: number };
		assert.equal(lock.pid, process.pid);
		await assert.rejects(stat(join(dir, ".work.lock.claim")), { code: "ENOENT" });
		await lease.release();
	});
});

test("lease.release leaves a lock that was replaced by another token", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const lease = await storage.open("work", BASE);
		const lockPath = join(cache, "storage", "work.lock");
		const replacement = JSON.stringify({
			pid: process.pid,
			token: "someone-else",
			createdAt: new Date().toISOString(),
		});
		await writeFile(lockPath, replacement);
		await lease.release();
		assert.equal(await readFile(lockPath, "utf8"), replacement);
	});
});

test("cross-process stale-lock reclaim: exactly one process wins", {
	timeout: 30_000,
}, async () => {
	await withTempDir(async (cache) => {
		const storageDir = join(cache, "storage");
		await mkdir(storageDir, { recursive: true });
		await writeFile(
			join(storageDir, "work.lock"),
			JSON.stringify({ pid: DEAD_PID, token: "old", createdAt: "then" }),
		);
		const releaseFile = join(cache, "release-winner");
		const script = `
import { access } from "node:fs/promises";
import { createNodeRuntime } from ${JSON.stringify(RUNTIME_URL)};
const runtime = createNodeRuntime({ cacheDir: process.env.NOCKET_CACHE_DIR });
try {
	const lease = await runtime.storage.open("work", { base: "base", template: "@nocket/base" });
	process.stdout.write("ACQUIRED\\n");
	for (let i = 0; i < 500; i++) {
		try {
			await access(process.env.NOCKET_RELEASE_FILE);
			break;
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	await lease.release();
} catch (error) {
	process.stdout.write("REJECTED " + (error?.code ?? String(error)) + "\\n");
}
`;
		const children = Array.from({ length: 4 }, () => {
			const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
				cwd: fileURLToPath(new URL("..", import.meta.url)),
				env: { ...process.env, NOCKET_CACHE_DIR: cache, NOCKET_RELEASE_FILE: releaseFile },
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			const exited = new Promise<{ code: number | null; stdout: string; stderr: string }>(
				(resolve, reject) => {
					child.on("error", reject);
					child.on("close", (code) => resolve({ code, stdout, stderr }));
				},
			);
			return { child, exited, stdout: () => stdout };
		});
		const deadline = Date.now() + 15_000;
		for (;;) {
			const reported = children.map(
				(entry) => entry.stdout().trim().split("\n").filter(Boolean).length,
			);
			if (reported.every((count) => count >= 1)) {
				break;
			}
			if (Date.now() > deadline) {
				for (const entry of children) {
					entry.child.kill("SIGKILL");
				}
				assert.fail(
					`children did not report in time: ${JSON.stringify(children.map((entry) => entry.stdout()))}`,
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		await writeFile(releaseFile, "go");
		const results = await Promise.all(children.map((entry) => entry.exited));
		const acquired = results.filter((result) => result.stdout.includes("ACQUIRED"));
		const rejected = results.filter((result) => result.stdout.includes("REJECTED E_STORAGE"));
		assert.equal(acquired.length, 1, JSON.stringify(results));
		assert.equal(rejected.length, 3, JSON.stringify(results));
		for (const result of results) {
			assert.equal(result.code, 0, result.stderr);
		}
		assert.deepEqual(await readdir(storageDir).then((names) => names.sort()), [
			"work.img",
			"work.json",
		]);
	});
});

test("storage metadata errors: corrupt, invalid, orphan image, missing image", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const dir = join(cache, "storage");
		await mkdir(dir, { recursive: true });

		// Corrupt JSON.
		await writeFile(join(dir, "corrupt.json"), "{not json");
		await rejectsWith(storage.inspect("corrupt"), "E_STORAGE", /corrupt/);
		await writeFile(join(dir, "corrupt.img"), "x");
		await rejectsWith(storage.open("corrupt", BASE), "E_STORAGE", /corrupt/);
		await assert.rejects(stat(join(dir, "corrupt.lock")), { code: "ENOENT" });

		// Invalid schema (wrong template for the base).
		await writeFile(
			join(dir, "invalid.json"),
			JSON.stringify({ version: 1, name: "invalid", base: "alpine", template: "@nocket/base" }),
		);
		await rejectsWith(storage.inspect("invalid"), "E_STORAGE", /invalid/);
		await rejectsWith(storage.open("invalid", ALPINE), "E_STORAGE", /invalid/);

		// Missing or unparseable createdAt.
		await writeFile(
			join(dir, "nodate.json"),
			JSON.stringify({ version: 1, name: "nodate", base: "base", template: "@nocket/base" }),
		);
		await rejectsWith(storage.inspect("nodate"), "E_STORAGE", /invalid/);
		await writeFile(
			join(dir, "baddate.json"),
			JSON.stringify({
				version: 1,
				name: "baddate",
				base: "base",
				template: "@nocket/base",
				createdAt: "yesterday",
			}),
		);
		await rejectsWith(storage.inspect("baddate"), "E_STORAGE", /invalid/);

		// Image without metadata.
		await writeFile(join(dir, "orphan.img"), "x");
		await rejectsWith(storage.inspect("orphan"), "E_STORAGE", /has a disk image but no metadata/);
		await rejectsWith(
			storage.open("orphan", BASE),
			"E_STORAGE",
			/has a disk image but no metadata/,
		);
		await assert.rejects(stat(join(dir, "orphan.lock")), { code: "ENOENT" });

		// Metadata without image.
		await writeFile(
			join(dir, "lost.json"),
			JSON.stringify({
				version: 1,
				name: "lost",
				base: "alpine",
				template: "@nocket/alpine",
				createdAt: "2026-01-01T00:00:00.000Z",
			}),
		);
		await rejectsWith(storage.inspect("lost"), "E_STORAGE", /missing its disk image/);
		await rejectsWith(storage.open("lost", ALPINE), "E_STORAGE", /missing its disk image/);
		await assert.rejects(stat(join(dir, "lost.lock")), { code: "ENOENT" });
	});
});

test("storage supports the custom base and validates arguments", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const storage = runtime.storage;
		assert.ok(storage !== undefined);
		const lease = await storage.open("img", CUSTOM);
		assert.deepEqual(lease.info, { name: "img", base: "custom", template: "custom" });
		await lease.release();
		assert.deepEqual(await storage.inspect("img"), {
			name: "img",
			base: "custom",
			template: "custom",
		});
		await rejectsWith(storage.open("img", ALPINE), "E_STORAGE", /belongs to custom/);

		for (const bad of ["../escape", "bad name", "", "-x"]) {
			await rejectsWith(storage.inspect(bad), "E_OPTION", /invalid storage name/);
			await rejectsWith(storage.open(bad, BASE), "E_OPTION", /invalid storage name/);
		}
		await rejectsWith(
			storage.open("mismatch", { base: "base", template: "@nocket/alpine" }),
			"E_OPTION",
			/does not match base/,
		);
		await rejectsWith(
			storage.open("badbase", { base: "bogus" as never, template: "custom" }),
			"E_OPTION",
			/invalid storage base/,
		);
		const leftovers = (await readdir(join(cache, "storage"))).filter((name) =>
			name.startsWith("badbase"),
		);
		assert.deepEqual(leftovers, [], "invalid open must not create files");
	});
});

// ---------------------------------------------------------------------------
// Template helpers (offline parts)
// ---------------------------------------------------------------------------

test("template helpers: base is always installed and cannot be removed", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		assert.equal(await runtime.templateInstalled("@nocket/base"), true);
		assert.equal(await runtime.templateInstalled("base"), true);
		assert.equal(await runtime.templateInstalled("@nocket/alpine"), false);
		assert.equal(await runtime.templateInstalled("alpine"), false);
		await runtime.installTemplate("@nocket/base");
		await runtime.installTemplate("base");
		assert.equal(await runtime.removeTemplate("alpine"), false);
		const error = await rejectsWith(
			runtime.removeTemplate("@nocket/base"),
			"E_OPTION",
			/built in and cannot be removed/,
		);
		assert.match(error.hint ?? "", /downloaded distro images/);
		await rejectsWith(runtime.templateInstalled("nope" as never), "E_OPTION", /unknown template/);
		await rejectsWith(runtime.installTemplate("nope" as never), "E_OPTION", /unknown template/);
		await rejectsWith(runtime.removeTemplate("nope" as never), "E_OPTION", /unknown template/);
	});
});

test("template helpers: remove cleans partial alpine downloads even without the image", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const versionDir = join(cache, "distros", "v-partial");
		await mkdir(versionDir, { recursive: true });
		await writeFile(join(versionDir, "alpine.erofs.part-1"), "partial");
		await writeFile(join(versionDir, "alpine.erofs.verified"), "{}");
		await writeFile(join(versionDir, "distros.json"), "{}");
		await writeFile(join(versionDir, "debian.erofs"), "keep");
		assert.equal(await runtime.templateInstalled("@nocket/alpine"), false);
		assert.equal(await runtime.removeTemplate("@nocket/alpine"), true);
		assert.deepEqual(await readdir(versionDir).then((names) => names.sort()), [
			"debian.erofs",
			"distros.json",
		]);
		assert.equal(await runtime.removeTemplate("@nocket/alpine"), false);
	});
});

test("template helpers: alpine install status follows cached distro images and remove cleans them", async () => {
	await withTempDir(async (cache) => {
		const runtime = createNodeRuntime({ cacheDir: cache });
		const versionDir = join(cache, "distros", "v-test");
		await mkdir(versionDir, { recursive: true });
		await writeFile(join(versionDir, "alpine.erofs"), "image");
		await writeFile(join(versionDir, "alpine.erofs.verified"), "{}");
		await writeFile(join(versionDir, "alpine.erofs.part-123"), "partial");
		await writeFile(join(versionDir, "distros.json"), "{}");
		await writeFile(join(versionDir, "debian.erofs"), "other");

		assert.equal(await runtime.templateInstalled("@nocket/alpine"), true);
		assert.equal(await runtime.templateInstalled("alpine"), true);
		assert.equal(await runtime.removeTemplate("alpine"), true);
		assert.equal(await runtime.templateInstalled("@nocket/alpine"), false);
		assert.equal(await runtime.removeTemplate("@nocket/alpine"), false);
		assert.deepEqual(await readdir(versionDir).then((names) => names.sort()), [
			"debian.erofs",
			"distros.json",
		]);
	});
});
