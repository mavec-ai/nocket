import assert from "node:assert/strict";
import { test } from "node:test";
import { createNocket, isMachineError, MachineError } from "@nocket/core";
import packageJson from "../package.json" with { type: "json" };
import { createWebNocket, migrateStorage } from "../src/index.ts";
import { ALPINE_IMAGE_SHA256, createWebRuntime } from "../src/runtime.ts";
import { probeBlobWorker } from "../src/worker.ts";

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

test("web runtime reports its versions, capabilities and built-in alpine image", async () => {
	const runtime = createWebRuntime();
	assert.equal(runtime.name, "web");
	assert.equal(runtime.version, packageJson.version);
	assert.equal(runtime.engineVersion, "0.3.0-261211-8c60aa6");
	assert.deepEqual(runtime.supports, {
		storage: true,
		hostEndpoints: false,
	});
	assert.ok(runtime.storage !== undefined);
	assert.equal(typeof runtime.storageController.list, "function");
	assert.equal(typeof runtime.storageController.remove, "function");
	assert.equal(typeof runtime.storageController.exportArchive, "function");
	assert.equal(typeof runtime.storageController.importArchive, "function");
	assert.equal(runtime.defaultNet, undefined);
	assert.equal(runtime.createEndpoint, undefined);
	assert.equal(runtime.cacheDir, undefined);
	const runtimeModuleUrl = new URL("../src/runtime.ts", import.meta.url);
	assert.deepEqual(await runtime.resolveDistro("alpine"), {
		kind: "http",
		url: new URL("./alpine.erofs", runtimeModuleUrl).href,
		sha256: ALPINE_IMAGE_SHA256,
	});
});

test("web storage validates names and base/template before touching browser APIs", async () => {
	const runtime = createWebRuntime();
	const storage = runtime.storage;
	assert.ok(storage !== undefined);
	await rejectsWith(storage.inspect("../bad"), "E_OPTION", /invalid storage name/);
	await rejectsWith(
		storage.open("work", { base: "base", template: "@nocket/alpine" }),
		"E_OPTION",
		/does not match base/,
	);
	await rejectsWith(
		storage.open("work", { base: "bogus" as never, template: "custom" }),
		"E_OPTION",
		/invalid storage base/,
	);
});

test("web Machine reports E_UNSUPPORTED for persistent storage outside a browser", async () => {
	const { Machine } = createNocket(createWebRuntime());
	await rejectsWith(
		Machine.boot({ storage: "persist" }),
		"E_UNSUPPORTED",
		/Web Locks|localStorage|IndexedDB/,
	);
	await rejectsWith(
		Machine.boot({ storage: { name: "work" } }),
		"E_UNSUPPORTED",
		/Web Locks|localStorage|IndexedDB/,
	);
});

test("web Machine explains that python-node and ffmpeg are not templates", async () => {
	const { Machine } = createNocket(createWebRuntime());
	const pythonNode = await rejectsWith(
		Machine.boot({ template: "python-node" as never }),
		"E_TEMPLATE",
		/\/etc\/kw-apk-enable.*sudo apk add python3 nodejs npm/,
	);
	assert.match(pythonNode.message, /not built in/);
	const ffmpeg = await rejectsWith(
		Machine.boot({ template: "ffmpeg" as never }),
		"E_TEMPLATE",
		/\/etc\/kw-apk-enable.*sudo apk add ffmpeg/,
	);
	assert.match(ffmpeg.message, /not built in/);
});

test("web Machine rejects host distro image paths with E_UNSUPPORTED", async () => {
	const { Machine } = createNocket(createWebRuntime());
	const error = await rejectsWith(
		Machine.boot({ template: { path: "/tmp/alpine.erofs" } }),
		"E_UNSUPPORTED",
		/host distro image paths/,
	);
	assert.match(error.hint ?? "", /template: \{ url/);
});

test("errors from the web runtime are real MachineErrors", () => {
	const error = new MachineError("E_TEMPLATE", "x", { hint: "y" });
	assert.equal(isMachineError(error), true);
	assert.equal(isMachineError(new Error("x")), false);
});

test("web runtime validates its transport option", () => {
	assert.throws(
		() => createWebRuntime({ transport: "bogus" as never }),
		(error: unknown) => {
			assert.ok(error instanceof MachineError);
			assert.equal(error.code, "E_OPTION");
			assert.match(error.message, /transport must be "auto", "worker" or "inline"/);
			assert.match(error.hint ?? "", /auto.*worker.*inline/i);
			return true;
		},
	);
});

test("web runtime validates storage backend and migration options", () => {
	assert.throws(
		() => createWebRuntime({ storageBackend: "bogus" as never }),
		(error: unknown) => {
			assert.ok(error instanceof MachineError);
			assert.equal(error.code, "E_OPTION");
			assert.match(error.message, /storageBackend must be "idb" or "opfs"/);
			return true;
		},
	);
	assert.throws(
		() => createWebRuntime({ migrateToOpfs: "yes" as never }),
		(error: unknown) => {
			assert.ok(error instanceof MachineError);
			assert.equal(error.code, "E_OPTION");
			assert.match(error.message, /migrateToOpfs must be a boolean/);
			return true;
		},
	);
	assert.throws(
		() => createWebRuntime({ onStorageMigrationProgress: 1 as never }),
		(error: unknown) => {
			assert.ok(error instanceof MachineError);
			assert.equal(error.code, "E_OPTION");
			assert.match(error.message, /onStorageMigrationProgress must be a function/);
			return true;
		},
	);
	const runtime = createWebRuntime({ storageBackend: "opfs", migrateToOpfs: true });
	assert.equal(typeof runtime.storageController.migrate, "function");
	assert.equal(typeof migrateStorage, "function");
});

test("createWebNocket builds machines with an explicit transport", async () => {
	const { Machine } = createWebNocket({ transport: "inline" });
	assert.equal(typeof Machine.boot, "function");
	await rejectsWith(
		Machine.boot({ storage: { name: "inline-factory" } }),
		"E_UNSUPPORTED",
		/Web Locks|localStorage|IndexedDB/,
	);
});

test("explicit worker transport reports how to enable blob workers when Worker is missing", async () => {
	const runtime = createWebRuntime({ transport: "worker" });
	const error = await rejectsWith(runtime.createKernel({} as never), "E_UNSUPPORTED", /Web Worker/);
	assert.match(error.hint ?? "", /worker-src blob:/);
	assert.match(error.hint ?? "", /transport: "inline"/);
});

test("probeBlobWorker reports unavailable workers and blocked worker startup", async () => {
	const originalWorker = (globalThis as { Worker?: unknown }).Worker;
	const originalCreate = URL.createObjectURL;
	const originalRevoke = URL.revokeObjectURL;
	try {
		delete (globalThis as { Worker?: unknown }).Worker;
		const missing = await probeBlobWorker();
		assert.equal(missing.ok, false);
		if (!missing.ok) {
			assert.match(missing.reason, /Web Worker/);
		}

		let terminated = 0;
		let revoked = 0;
		class BlockedWorker {
			onmessage: ((event: { data: unknown }) => void) | null = null;
			onerror: ((event: { message?: string; preventDefault?: () => void }) => void) | null = null;
			onmessageerror: (() => void) | null = null;
			constructor() {
				queueMicrotask(() =>
					this.onerror?.({
						message: "Refused to create a worker from blob",
						preventDefault() {},
					}),
				);
			}
			postMessage() {}
			terminate() {
				terminated++;
			}
		}
		(globalThis as { Worker?: unknown }).Worker = BlockedWorker;
		URL.createObjectURL = () => "blob:probe";
		URL.revokeObjectURL = () => {
			revoked++;
		};
		const blocked = await probeBlobWorker();
		assert.equal(blocked.ok, false);
		if (!blocked.ok) {
			assert.match(blocked.reason, /Refused to create a worker/);
		}
		assert.equal(terminated, 1);
		assert.equal(revoked, 1);

		class ReadyWorker {
			onmessage: ((event: { data: unknown }) => void) | null = null;
			onerror: ((event: { message?: string; preventDefault?: () => void }) => void) | null = null;
			onmessageerror: (() => void) | null = null;
			constructor() {
				queueMicrotask(() => this.onmessage?.({ data: "ok" }));
			}
			postMessage() {}
			terminate() {
				terminated++;
			}
		}
		(globalThis as { Worker?: unknown }).Worker = ReadyWorker;
		const ready = await probeBlobWorker();
		assert.deepEqual(ready, { ok: true });
		assert.equal(terminated, 2);
		assert.equal(revoked, 2);

		class SilentWorker {
			onmessage: ((event: { data: unknown }) => void) | null = null;
			onerror: ((event: { message?: string; preventDefault?: () => void }) => void) | null = null;
			onmessageerror: (() => void) | null = null;
			postMessage() {}
			terminate() {
				terminated++;
			}
		}
		(globalThis as { Worker?: unknown }).Worker = SilentWorker;
		const timedOut = await probeBlobWorker(10);
		assert.equal(timedOut.ok, false);
		if (!timedOut.ok) {
			assert.match(timedOut.reason, /did not start within 10 ms/);
		}
		assert.equal(terminated, 3);
		assert.equal(revoked, 3);
	} finally {
		if (originalWorker === undefined) {
			delete (globalThis as { Worker?: unknown }).Worker;
		} else {
			(globalThis as { Worker?: unknown }).Worker = originalWorker;
		}
		URL.createObjectURL = originalCreate;
		URL.revokeObjectURL = originalRevoke;
	}
});
