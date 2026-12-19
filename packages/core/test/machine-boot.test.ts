import assert from "node:assert/strict";
import { test } from "node:test";
import { BootError, type CreateKernelOptions, MemoryFs, type NetBackend } from "unkernel";
import { type BootOptions, createNocket, MachineError, type ProgressEvent } from "../src/index.ts";
import { FakeRuntime } from "./helpers/fake-runtime.ts";

function bootWith(runtime: FakeRuntime, options?: BootOptions) {
	const { Machine } = createNocket(runtime);
	return Machine.boot(options);
}

async function rejectsWith(
	promise: Promise<unknown>,
	code: string,
	pattern?: RegExp,
): Promise<MachineError> {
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

const stages = (events: ProgressEvent[]) => events.map((event) => event.stage);

test("boot() with no options boots @nocket/base with documented defaults", async () => {
	const runtime = new FakeRuntime();
	const events: ProgressEvent[] = [];
	const vm = await bootWith(runtime, { onProgress: (event) => events.push(event) });

	assert.equal(runtime.checkSupportCalls, 1);
	assert.equal(runtime.createKernelOptions.length, 1);
	const options = runtime.createKernelOptions[0] as CreateKernelOptions;
	assert.equal(options.distro, undefined);
	assert.equal(options.memoryMiB, 512);
	assert.equal(options.cpus, 1);
	assert.ok(options.net !== undefined, "net auto passes the default backend");
	assert.ok(options.mounts !== undefined && "/work" in options.mounts);
	assert.ok((options.mounts as Record<string, unknown>)["/work"] instanceof MemoryFs);
	assert.equal(options.disks, undefined);
	assert.equal(options.restore, undefined);

	assert.deepEqual(
		events.map((event) => [event.stage, event.detail]),
		[
			["support", undefined],
			["template", "@nocket/base"],
			["boot", "@nocket/base"],
			["ready", undefined],
		],
	);

	assert.deepEqual(vm.info, {
		name: "nocket",
		version: "0.2.0",
		engine: "0.3.0-fake",
		template: "@nocket/base",
		memoryMiB: 512,
		cpus: 1,
		storage: "ephemeral",
		network: "on",
		state: "running",
		transport: "inline",
		mounts: ["/work"],
		supports: { storage: true, hostEndpoints: true },
	});
	assert.equal(vm.state, "running");
});

test("info reports configured mounts sorted and runtime supports", async () => {
	const runtime = new FakeRuntime();
	const vm = await bootWith(runtime, {
		mounts: { "/z": { "z.txt": "z" }, "/a": { "a.txt": "a" } },
	});
	assert.deepEqual(vm.info.mounts, ["/a", "/work", "/z"]);
	assert.deepEqual(vm.info.supports, { storage: true, hostEndpoints: true });

	const limited = new FakeRuntime({
		supports: { storage: false, hostEndpoints: false },
		distro: undefined,
	});
	const limitedVm = await bootWith(limited);
	assert.deepEqual(limitedVm.info.mounts, ["/work"]);
	assert.deepEqual(limitedVm.info.supports, { storage: false, hostEndpoints: false });
});

test("boot() passes custom memoryMiB, cpus and mounts to the kernel", async () => {
	const runtime = new FakeRuntime();
	const vm = await bootWith(runtime, {
		memoryMiB: 1024,
		cpus: 2,
		mounts: { "/data": { "a.txt": "A" }, "/work": { "readme.txt": "hello" } },
	});
	const options = runtime.createKernelOptions[0] as CreateKernelOptions;
	assert.equal(options.memoryMiB, 1024);
	assert.equal(options.cpus, 2);
	const mounts = options.mounts as Record<string, unknown>;
	assert.ok(mounts["/data"] instanceof MemoryFs);
	assert.ok(mounts["/work"] instanceof MemoryFs);
	assert.equal((mounts["/work"] as MemoryFs).readText("/readme.txt"), "hello");
	assert.equal((mounts["/data"] as MemoryFs).readText("/a.txt"), "A");
	assert.equal(vm.info.cpus, 2);
	assert.equal(vm.info.memoryMiB, 1024);
});

test("boot() rejects when the engine lacks support, with a JSPI hint", async () => {
	const runtime = new FakeRuntime({
		supportReport: { ok: false, jspi: false, problems: ["WebAssembly.Suspending is missing"] },
	});
	const error = await rejectsWith(bootWith(runtime), "E_UNSUPPORTED", /JSPI/);
	assert.match(error.message, /WebAssembly\.Suspending/);
	assert.equal(runtime.createKernelOptions.length, 0);
});

test("boot() wraps checkSupport failures as E_INTERNAL and pre-aborted signals as E_ABORTED", async () => {
	const failing = new FakeRuntime({
		checkSupportImpl: () => Promise.reject(new Error("boom")),
	});
	await rejectsWith(bootWith(failing), "E_INTERNAL", /boom/);

	const aborted = new FakeRuntime();
	const controller = new AbortController();
	controller.abort();
	await rejectsWith(bootWith(aborted, { signal: controller.signal }), "E_ABORTED");
	assert.equal(aborted.checkSupportCalls, 0);
});

test("boot() validates options before touching the runtime", async () => {
	const cases: { options: unknown; code: string; pattern?: RegExp }[] = [
		{ options: "nope", code: "E_OPTION" },
		{ options: { memoryMiB: 0 }, code: "E_OPTION", pattern: /memoryMiB/ },
		{ options: { memoryMiB: 63 }, code: "E_OPTION" },
		{ options: { memoryMiB: 1.5 }, code: "E_OPTION" },
		{ options: { memoryMiB: 70000 }, code: "E_OPTION" },
		{ options: { memoryMiB: "512" }, code: "E_OPTION" },
		{ options: { cpus: 0 }, code: "E_OPTION", pattern: /cpus/ },
		{ options: { cpus: 17 }, code: "E_OPTION" },
		{ options: { cpus: 1.5 }, code: "E_OPTION" },
		{
			options: { template: "nope" },
			code: "E_TEMPLATE",
			pattern: /@nocket\/base, @nocket\/alpine/,
		},
		{
			options: { template: "python-node" },
			code: "E_TEMPLATE",
			pattern: /sudo apk add python3 nodejs npm/,
		},
		{ options: { template: "ffmpeg" }, code: "E_TEMPLATE", pattern: /sudo apk add ffmpeg/ },
		{ options: { template: { url: "https://x/a", path: "/a" } }, code: "E_OPTION" },
		{ options: { template: {} }, code: "E_OPTION" },
		{ options: { storage: "weird" }, code: "E_OPTION" },
		{ options: { storage: { name: "bad name" } }, code: "E_OPTION" },
		{ options: { storage: { name: "" } }, code: "E_OPTION" },
		{ options: { storage: { name: "work", size: 1 } }, code: "E_OPTION" },
		{ options: { net: "sometimes" }, code: "E_OPTION" },
		{ options: { policy: { allow: ["bad*pattern"] } }, code: "E_OPTION" },
		{
			options: { policy: { allows: ["example.com"] } },
			code: "E_OPTION",
			pattern: /unknown policy field/,
		},
		{ options: { onProgress: "yes" }, code: "E_OPTION" },
		{ options: { mounts: [] }, code: "E_OPTION" },
		{ options: { mounts: { "/": {} } }, code: "E_OPTION" },
		{ options: { memryMiB: 1024 }, code: "E_OPTION", pattern: /unknown boot option/ },
	];
	for (const { options, code, pattern } of cases) {
		const runtime = new FakeRuntime();
		await rejectsWith(bootWith(runtime, options as BootOptions), code, pattern);
		assert.equal(runtime.checkSupportCalls, 0, `runtime touched for ${JSON.stringify(options)}`);
	}
});

test("alpine template: alias and canonical name resolve the distro with free options", async () => {
	const runtime = new FakeRuntime({
		downloadEvents: [
			{ loaded: 1_000_000, total: 4_000_000 },
			{ done: true, cached: false },
		],
	});
	const events: ProgressEvent[] = [];
	const vm = await bootWith(runtime, {
		template: "alpine",
		memoryMiB: 1024,
		cpus: 2,
		onProgress: (event) => events.push(event),
	});
	assert.equal(runtime.resolveDistroCalls, 1);
	const options = runtime.createKernelOptions[0] as CreateKernelOptions;
	assert.equal(options.distro, "/fake/alpine.erofs");
	assert.equal(options.memoryMiB, 1024);
	assert.equal(options.cpus, 2);
	assert.equal(vm.info.template, "@nocket/alpine");
	assert.deepEqual(
		events.map((event) => [event.stage, event.detail]),
		[
			["support", undefined],
			["template", "@nocket/alpine"],
			["download", "25%"],
			["download", "downloaded"],
			["boot", "@nocket/alpine"],
			["ready", undefined],
		],
	);

	const canonical = new FakeRuntime();
	const vm2 = await bootWith(canonical, { template: "@nocket/alpine" });
	assert.equal(vm2.info.template, "@nocket/alpine");
	assert.equal(canonical.createKernelOptions[0]?.distro, "/fake/alpine.erofs");
});

test("alpine template reports cached downloads and rejects when the platform cannot resolve it", async () => {
	const cached = new FakeRuntime({
		downloadEvents: [{ done: true, cached: true }, { done: true }],
	});
	const events: ProgressEvent[] = [];
	await bootWith(cached, { template: "@nocket/alpine", onProgress: (event) => events.push(event) });
	assert.deepEqual(
		events.filter((event) => event.stage === "download").map((event) => event.detail),
		["cached", "downloaded"],
	);

	const webLike = new FakeRuntime({ distro: undefined, noDefaultNet: true });
	await rejectsWith(
		bootWith(webLike, { template: "@nocket/alpine" }),
		"E_TEMPLATE",
		/template: \{ url/,
	);

	const failing = new FakeRuntime({ distroError: new Error("registry down") });
	await rejectsWith(
		bootWith(failing, { template: "@nocket/alpine" }),
		"E_INTERNAL",
		/registry down/,
	);
});

test("template url and path references boot distro images directly", async () => {
	const urlRuntime = new FakeRuntime();
	await bootWith(urlRuntime, {
		template: { url: "https://example.com/alpine.erofs", sha256: "b".repeat(64) },
	});
	assert.equal(urlRuntime.resolveDistroCalls, 0);
	assert.deepEqual(urlRuntime.createKernelOptions[0]?.distro, {
		kind: "http",
		url: "https://example.com/alpine.erofs",
		sha256: "b".repeat(64),
	});

	const pathRuntime = new FakeRuntime();
	const vm = await bootWith(pathRuntime, { template: { path: "/images/custom.erofs" } });
	assert.equal(pathRuntime.resolveDistroCalls, 0);
	assert.equal(pathRuntime.createKernelOptions[0]?.distro, "/images/custom.erofs");
	assert.equal(vm.info.template, "custom");
});

test("network modes select the backend and are reflected in info", async () => {
	const off = new FakeRuntime();
	const vmOff = await bootWith(off, { net: "off" });
	assert.equal(off.defaultBackends.length, 0);
	assert.equal(off.createKernelOptions[0]?.net, undefined);
	assert.equal(vmOff.info.network, "off");

	const auto = new FakeRuntime();
	const vmAuto = await bootWith(auto);
	assert.equal(auto.defaultBackends.length, 1);
	assert.equal(auto.createKernelOptions[0]?.net, auto.defaultBackends[0]);
	assert.equal(vmAuto.info.network, "on");

	const customBackend: NetBackend = {
		connect: () => {
			throw new Error("not used");
		},
		lookup: () => Promise.resolve([]),
	};
	const custom = new FakeRuntime();
	const vmCustom = await bootWith(custom, { net: customBackend });
	const customNet = custom.createKernelOptions[0]?.net;
	assert.ok(
		customNet !== undefined && customNet !== customBackend,
		"custom backends are wrapped in a managed facade",
	);
	assert.equal(vmCustom.info.network, "custom");

	const web = new FakeRuntime({ noDefaultNet: true });
	const vmWeb = await bootWith(web);
	assert.equal(web.createKernelOptions[0]?.net, undefined);
	assert.equal(vmWeb.info.network, "off");
});

test("policy wraps the network backend (and only when set)", async () => {
	const plain = new FakeRuntime();
	await bootWith(plain, { policy: undefined });
	assert.equal(plain.createKernelOptions[0]?.net, plain.defaultBackends[0]);

	const wrapped = new FakeRuntime();
	const customBackend: NetBackend = {
		connect: () => {
			throw new Error("not used");
		},
		lookup: () => Promise.resolve([]),
	};
	await bootWith(wrapped, { net: customBackend, policy: { allow: ["example.com"] } });
	const net = wrapped.createKernelOptions[0]?.net;
	assert.ok(net !== undefined);
	assert.notEqual(net, customBackend, "policy must wrap the backend");
});

test("storage: open receives customNet context for custom backends/policies", async () => {
	const customBackend: NetBackend = {
		connect: () => {
			throw new Error("not used");
		},
		lookup: () => Promise.resolve([]),
	};
	const custom = new FakeRuntime();
	await bootWith(custom, { net: customBackend, storage: { name: "work" } });
	assert.deepEqual(custom.storageCalls.find((call) => call.op === "open")?.context, {
		customNet: true,
	});

	const policyDefault = new FakeRuntime();
	await bootWith(policyDefault, {
		policy: { allow: ["example.com"] },
		storage: { name: "work" },
	});
	assert.equal(
		policyDefault.storageCalls.find((call) => call.op === "open")?.context?.customNet,
		true,
	);

	const offPolicy = new FakeRuntime();
	await bootWith(offPolicy, {
		net: "off",
		policy: { allow: ["example.com"] },
		storage: { name: "work" },
	});
	assert.equal(
		offPolicy.storageCalls.find((call) => call.op === "open")?.context?.customNet,
		false,
	);

	const plain = new FakeRuntime();
	await bootWith(plain, { storage: { name: "work" } });
	assert.equal(plain.storageCalls.find((call) => call.op === "open")?.context?.customNet, false);

	const restored = new FakeRuntime();
	const vm = await bootWith(restored, { net: customBackend, storage: { name: "work" } });
	const snapshot = await vm.snapshot();
	restored.storageCalls.length = 0;
	await vm.restore(snapshot);
	assert.deepEqual(restored.storageCalls.find((call) => call.op === "open")?.context, {
		customNet: true,
	});
});

test("BootError stages map to E_UNSUPPORTED / E_BOOT and distro fetch errors to E_TEMPLATE", async () => {
	const supportRuntime = new FakeRuntime({
		kernelFactory: () => {
			throw new BootError("support", "no JSPI");
		},
	});
	await rejectsWith(bootWith(supportRuntime), "E_UNSUPPORTED", /no JSPI/);

	const bootRuntime = new FakeRuntime({
		kernelFactory: () => {
			throw new BootError("boot", "instantiation failed");
		},
	});
	const err = await rejectsWith(bootWith(bootRuntime), "E_BOOT", /instantiation failed/);
	assert.match(err.hint ?? "", /memoryMiB/);

	const distroErrorRuntime = new FakeRuntime({
		kernelFactory: () => {
			throw Object.assign(new Error("image is neither erofs nor ext4"), {
				name: "DistroFetchError",
				offline: false,
			});
		},
	});
	await rejectsWith(
		bootWith(distroErrorRuntime, { template: "@nocket/alpine" }),
		"E_TEMPLATE",
		/download|image/i,
	);
});

test("boot() survives an onProgress listener that throws", async () => {
	const runtime = new FakeRuntime();
	let calls = 0;
	const vm = await bootWith(runtime, {
		onProgress: () => {
			calls++;
			throw new Error("listener boom");
		},
	});
	assert.ok(calls >= 4, "every stage was still emitted");
	assert.equal(vm.state, "running");
	assert.equal(runtime.kernels[0]?.exitedSettled, false);
	await vm.stop();
});

test("boot() aborts while resolving the distro image", async () => {
	const runtime = new FakeRuntime({
		distro: (signal?: AbortSignal) =>
			new Promise((_resolve, reject) => {
				signal?.addEventListener(
					"abort",
					() => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
					{ once: true },
				);
			}),
	});
	const controller = new AbortController();
	const pending = bootWith(runtime, {
		template: "@nocket/alpine",
		storage: { name: "work" },
		signal: controller.signal,
	});
	setTimeout(() => controller.abort(), 15);
	await rejectsWith(pending, "E_ABORTED");
	assert.equal(runtime.createKernelOptions.length, 0);
	assert.equal(runtime.leases.length, 1);
	assert.equal(runtime.leases[0]?.released, true, "abort releases the storage lease");
	assert.equal(runtime.activeLeaseNames.size, 0);
});

// ---------------------------------------------------------------------------
// Persistent storage
// ---------------------------------------------------------------------------

test("storage: persist names the disk after the template base", async () => {
	const baseRuntime = new FakeRuntime();
	const baseVm = await bootWith(baseRuntime, { storage: "persist" });
	assert.deepEqual(
		baseRuntime.storageCalls.map((call) => [call.op, call.name, call.create]),
		[["open", "base", { base: "base", template: "@nocket/base" }]],
	);
	assert.deepEqual(baseRuntime.createKernelOptions[0]?.disks, [
		{ kind: "file", path: "/fake/storage/base.img" },
	]);
	assert.equal(baseVm.info.storage, "base");
	assert.equal(baseVm.info.template, "@nocket/base");

	const alpineRuntime = new FakeRuntime();
	const alpineVm = await bootWith(alpineRuntime, {
		template: "@nocket/alpine",
		storage: "persist",
	});
	assert.deepEqual(
		alpineRuntime.storageCalls.map((call) => [call.op, call.name, call.create]),
		[["open", "alpine", { base: "alpine", template: "@nocket/alpine" }]],
	);
	assert.equal(alpineVm.info.storage, "alpine");
	assert.equal(alpineVm.info.template, "@nocket/alpine");
	assert.equal(alpineRuntime.createKernelOptions[0]?.distro, "/fake/alpine.erofs");
});

test("storage: named storage with an explicit template creates it for that base", async () => {
	const runtime = new FakeRuntime();
	const vm = await bootWith(runtime, {
		template: "alpine",
		storage: { name: "work" },
	});
	assert.deepEqual(
		runtime.storageCalls.map((call) => [call.op, call.name, call.create]),
		[["open", "work", { base: "alpine", template: "@nocket/alpine" }]],
	);
	assert.deepEqual(runtime.storageRecords.get("work"), {
		name: "work",
		base: "alpine",
		template: "@nocket/alpine",
	});
	assert.deepEqual(runtime.createKernelOptions[0]?.disks, [
		{ kind: "file", path: "/fake/storage/work.img" },
	]);
	assert.equal(vm.info.storage, "work");
	assert.equal(vm.info.template, "@nocket/alpine");
});

test("storage: named storage without a template resumes the stored template", async () => {
	const runtime = new FakeRuntime({
		storageRecords: { work: { name: "work", base: "alpine", template: "@nocket/alpine" } },
	});
	const events: ProgressEvent[] = [];
	const vm = await bootWith(runtime, {
		storage: { name: "work" },
		onProgress: (event) => events.push(event),
	});
	assert.deepEqual(
		runtime.storageCalls.map((call) => [call.op, call.name]),
		[
			["inspect", "work"],
			["open", "work"],
		],
	);
	assert.deepEqual(runtime.storageCalls[1]?.create, { base: "alpine", template: "@nocket/alpine" });
	assert.equal(runtime.resolveDistroCalls, 1);
	assert.equal(runtime.createKernelOptions[0]?.distro, "/fake/alpine.erofs");
	assert.equal(vm.info.template, "@nocket/alpine");
	assert.equal(vm.info.storage, "work");
	assert.deepEqual(stages(events), ["support", "template", "boot", "ready"]);
	assert.equal(events[1]?.detail, "@nocket/alpine");
});

test("storage: named storage without a template defaults to @nocket/base when it does not exist", async () => {
	const runtime = new FakeRuntime();
	const vm = await bootWith(runtime, { storage: { name: "fresh" } });
	assert.deepEqual(
		runtime.storageCalls.map((call) => [call.op, call.name, call.create]),
		[
			["inspect", "fresh", undefined],
			["open", "fresh", { base: "base", template: "@nocket/base" }],
		],
	);
	assert.equal(runtime.resolveDistroCalls, 0);
	assert.equal(vm.info.template, "@nocket/base");
	assert.equal(vm.info.storage, "fresh");
});

test("storage: a named storage of a custom distro image cannot be resumed without its template", async () => {
	const runtime = new FakeRuntime({
		storageRecords: { img: { name: "img", base: "custom", template: "custom" } },
	});
	const error = await rejectsWith(
		bootWith(runtime, { storage: { name: "img" } }),
		"E_STORAGE",
		/created from a custom distro image/,
	);
	assert.match(error.hint ?? "", /same template/);
	assert.equal(runtime.createKernelOptions.length, 0);
	assert.equal(
		runtime.storageCalls.some((call) => call.op === "open"),
		false,
	);
});

test("storage: a template that does not match the stored base is rejected with E_STORAGE", async () => {
	const runtime = new FakeRuntime({
		storageRecords: { work: { name: "work", base: "alpine", template: "@nocket/alpine" } },
	});
	const error = await rejectsWith(
		bootWith(runtime, { template: "@nocket/base", storage: { name: "work" } }),
		"E_STORAGE",
		/belongs to @nocket\/alpine/,
	);
	assert.match(error.hint ?? "", /Boot with @nocket\/alpine/);
	assert.equal(runtime.createKernelOptions.length, 0);
	assert.equal(runtime.leases.length, 0);
});

test("storage: in-use storage from another process rejects with E_STORAGE", async () => {
	const runtime = new FakeRuntime({
		storageRecords: { work: { name: "work", base: "alpine", template: "@nocket/alpine" } },
	});
	runtime.lockedByOther.add("work");
	const error = await rejectsWith(
		bootWith(runtime, { template: "alpine", storage: { name: "work" } }),
		"E_STORAGE",
		/in use/,
	);
	assert.match(error.hint ?? "", /another storage name/);
	assert.equal(runtime.createKernelOptions.length, 0);
});

test("storage: unsupported runtimes reject before inspecting or resolving", async () => {
	const runtime = new FakeRuntime({ supports: { storage: false }, distro: undefined });
	await rejectsWith(
		bootWith(runtime, { template: "alpine", storage: "persist" }),
		"E_UNSUPPORTED",
		/ephemeral/,
	);
	await rejectsWith(bootWith(runtime, { storage: { name: "work" } }), "E_UNSUPPORTED", /ephemeral/);
	assert.equal(runtime.resolveDistroCalls, 0);
	assert.equal(runtime.storageCalls.length, 0);
	assert.equal(runtime.createKernelOptions.length, 0);
});

test("storage: inspect and open failures are wrapped as E_STORAGE", async () => {
	const inspectFail = new FakeRuntime({ storageInspectError: new Error("EACCES") });
	const inspectError = await rejectsWith(
		bootWith(inspectFail, { storage: { name: "work" } }),
		"E_STORAGE",
		/EACCES/,
	);
	assert.ok(inspectError.cause instanceof Error);

	const openFail = new FakeRuntime({ storageOpenError: new Error("disk on fire") });
	const openError = await rejectsWith(
		bootWith(openFail, { template: "alpine", storage: { name: "work" } }),
		"E_STORAGE",
		/disk on fire/,
	);
	assert.ok(openError.cause instanceof Error);
	assert.equal(openFail.createKernelOptions.length, 0);
});

test("storage: a failed boot releases the storage lease", async () => {
	const runtime = new FakeRuntime({
		kernelFactory: () => {
			throw new BootError("boot", "no memory");
		},
	});
	await rejectsWith(
		bootWith(runtime, { template: "alpine", storage: { name: "work" } }),
		"E_BOOT",
		/no memory/,
	);
	assert.equal(runtime.leases.length, 1);
	assert.equal(runtime.leases[0]?.released, true);
	assert.equal(runtime.activeLeaseNames.size, 0);
});

test("storage: a distro download failure releases the storage lease", async () => {
	const offline = Object.assign(new Error("offline"), { name: "DistroFetchError", offline: true });
	const runtime = new FakeRuntime({ distroError: offline });
	const error = await rejectsWith(
		bootWith(runtime, { template: "@nocket/alpine", storage: { name: "work" } }),
		"E_TEMPLATE",
		/offline/,
	);
	assert.match(error.hint ?? "", /No network connection/);
	assert.equal(runtime.leases.length, 1);
	assert.equal(runtime.leases[0]?.released, true);
	assert.equal(runtime.activeLeaseNames.size, 0);
	assert.equal(runtime.createKernelOptions.length, 0);
});

test("storage: a successful boot keeps the lease; stop() releases it", async () => {
	const runtime = new FakeRuntime();
	const vm = await bootWith(runtime, { template: "alpine", storage: { name: "work" } });
	assert.equal(runtime.leases.length, 1);
	assert.equal(runtime.leases[0]?.released, false);
	assert.equal(runtime.activeLeaseNames.has("work"), true);
	await vm.stop();
	assert.equal(runtime.leases[0]?.released, true);
	assert.equal(runtime.leases[0]?.releaseCalls, 1);
	assert.equal(runtime.activeLeaseNames.size, 0);
	await vm.stop();
	assert.equal(runtime.leases[0]?.releaseCalls, 1, "release stays idempotent");
});

// ---------------------------------------------------------------------------
// Backend ownership across kernel lifecycles
// ---------------------------------------------------------------------------

test("a user-supplied backend is not closed by the kernel and survives restore/reset", async () => {
	let closedCount = 0;
	const lookups: string[] = [];
	const backend: NetBackend = {
		connect() {
			throw new Error("not used");
		},
		lookup(name) {
			lookups.push(name);
			return Promise.resolve(["203.0.113.5"]);
		},
		close() {
			closedCount++;
		},
	};
	const runtime = new FakeRuntime();
	const vm = await bootWith(runtime, { template: "@nocket/alpine", net: backend });
	try {
		const net1 = runtime.createKernelOptions[0]?.net as NetBackend;
		assert.ok(net1 !== backend);
		// Simulate the engine closing the network when the kernel exits.
		net1.close?.();
		assert.equal(closedCount, 0, "the user's backend must stay open");
		const snap = await vm.snapshot();
		await vm.restore(snap);
		const net2 = runtime.createKernelOptions[1]?.net as NetBackend;
		assert.ok(net2 !== net1 && net2 !== undefined);
		assert.deepEqual(await net2.lookup("after-restore.example"), ["203.0.113.5"]);
		await vm.reset();
		const net3 = runtime.createKernelOptions[2]?.net as NetBackend;
		assert.ok(net3 !== net2 && net3 !== undefined);
		assert.deepEqual(await net3.lookup("after-reset.example"), ["203.0.113.5"]);
		assert.deepEqual(lookups, ["after-restore.example", "after-reset.example"]);
		assert.equal(closedCount, 0);
	} finally {
		await vm.stop();
	}
});
