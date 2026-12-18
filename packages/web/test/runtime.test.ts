import assert from "node:assert/strict";
import { test } from "node:test";
import { createNocket, isMachineError, MachineError } from "@nocket/core";
import packageJson from "../package.json" with { type: "json" };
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
	assert.equal(runtime.version, packageJson.version);
	assert.equal(runtime.engineVersion, "0.3.0-261211-8c60aa6");
	assert.deepEqual(runtime.supports, {
		storage: false,
		hostEndpoints: false,
	});
	assert.equal(runtime.storage, undefined);
	assert.equal(runtime.defaultNet, undefined);
	assert.equal(runtime.createEndpoint, undefined);
	assert.equal(runtime.cacheDir, undefined);
	assert.equal(await runtime.resolveDistro("alpine"), undefined);
});

test("web Machine rejects persistent storage with E_UNSUPPORTED before booting", async () => {
	const { Machine } = createNocket(createWebRuntime());
	const persist = await rejectsWith(
		Machine.boot({ storage: "persist" }),
		"E_UNSUPPORTED",
		/ephemeral/,
	);
	assert.match(persist.message, /not supported on web/);
	await rejectsWith(Machine.boot({ storage: { name: "work" } }), "E_UNSUPPORTED");
});

test("web Machine rejects the alpine template (no hosted image) with a url hint", async () => {
	const { Machine } = createNocket(createWebRuntime());
	for (const template of ["@nocket/alpine", "alpine"] as const) {
		const error = await rejectsWith(Machine.boot({ template }), "E_TEMPLATE", /alpine/);
		assert.match(error.hint ?? "", /template: \{ url/);
		assert.match(error.hint ?? "", /@nocket\/base/);
	}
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
