import assert from "node:assert/strict";
import { test } from "node:test";
import { createNocket, isMachineError, MachineError } from "@nocket/core";
import packageJson from "../package.json" with { type: "json" };
import { ALPINE_IMAGE_SHA256, createWebRuntime } from "../src/runtime.ts";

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
