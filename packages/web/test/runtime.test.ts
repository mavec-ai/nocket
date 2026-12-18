import assert from "node:assert/strict";
import { test } from "node:test";
import { createVmly, isMachineError, MachineError } from "@vmly/core";
import { createWebRuntime } from "../src/runtime.ts";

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

test("web runtime reports its versions, capabilities and unsupported features", async () => {
	const runtime = createWebRuntime();
	assert.equal(runtime.name, "web");
	assert.equal(runtime.version, "0.1.0");
	assert.equal(runtime.engineVersion, "0.3.0-261211-8c60aa6");
	assert.deepEqual(runtime.supports, {
		storage: false,
		snapshotTemplates: false,
		hostEndpoints: false,
	});
	assert.equal(runtime.storage, undefined);
	assert.equal(runtime.defaultNet, undefined);
	assert.equal(runtime.createEndpoint, undefined);
	assert.equal(runtime.cacheDir, undefined);
	assert.equal(await runtime.resolveDistro("alpine"), undefined);
	assert.equal(await runtime.templateSnapshot.get("any-key"), undefined);
	await rejectsWith(runtime.templateSnapshot.put("any-key", new Uint8Array([1])), "E_UNSUPPORTED");
});

test("web Machine rejects persistent storage with E_UNSUPPORTED before booting", async () => {
	const { Machine } = createVmly(createWebRuntime());
	const persist = await rejectsWith(
		Machine.boot({ storage: "persist" }),
		"E_UNSUPPORTED",
		/ephemeral/,
	);
	assert.match(persist.message, /not supported on web/);
	await rejectsWith(Machine.boot({ storage: { name: "work" } }), "E_UNSUPPORTED");
});

test("web Machine rejects recipe templates with E_TEMPLATE pointing to url templates", async () => {
	const { Machine } = createVmly(createWebRuntime());
	const error = await rejectsWith(
		Machine.boot({ template: "python-node" }),
		"E_TEMPLATE",
		/not available on web/,
	);
	assert.match(error.hint ?? "", /\{ url/);
	const ffmpeg = await rejectsWith(Machine.boot({ template: "ffmpeg" }), "E_TEMPLATE");
	assert.match(ffmpeg.hint ?? "", /\{ url/);
});

test("web Machine rejects the alpine built-in (no hosted image) with a url hint", async () => {
	const { Machine } = createVmly(createWebRuntime());
	const error = await rejectsWith(Machine.boot({ template: "alpine" }), "E_TEMPLATE", /alpine/);
	assert.match(error.hint ?? "", /template: \{ url/);
});

test("errors from the web runtime are real MachineErrors", () => {
	const error = new MachineError("E_TEMPLATE", "x", { hint: "y" });
	assert.equal(isMachineError(error), true);
	assert.equal(isMachineError(new Error("x")), false);
});

test("web Machine rejects host distro image paths with E_UNSUPPORTED", async () => {
	const { Machine } = createVmly(createWebRuntime());
	const error = await rejectsWith(
		Machine.boot({ template: { path: "/tmp/alpine.erofs" } }),
		"E_UNSUPPORTED",
		/host distro image paths/,
	);
	assert.match(error.hint ?? "", /template: \{ url/);
});
