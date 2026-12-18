import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BootError,
	type CreateKernelOptions,
	type DiskSpec,
	MemoryFs,
	type NetBackend,
} from "unkernel";
import { type BootOptions, createVmly, MachineError, type ProgressEvent } from "../src/index.ts";
import { getRecipe } from "../src/recipes.ts";
import { recipeCacheKey } from "../src/template.ts";
import {
	encodedFakeSnapshot,
	FakeKernel,
	FakeRuntime,
	markerAwareHandler,
	ok,
} from "./helpers/fake-runtime.ts";

function bootWith(runtime: FakeRuntime, options?: BootOptions) {
	const { Machine } = createVmly(runtime);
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

test("boot() with no options boots the base shell with documented defaults", async () => {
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
		events.map((event) => event.stage),
		["support", "template", "boot", "ready"],
	);
	assert.equal(events[1]?.detail, "base");
	assert.equal(events[2]?.detail, "base");

	assert.deepEqual(vm.info, {
		name: "vmly",
		version: "0.1.0",
		engine: "0.3.0-fake",
		template: "base",
		memoryMiB: 512,
		cpus: 1,
		storage: "ephemeral",
		network: "on",
		state: "running",
		transport: "inline",
	});
	assert.equal(vm.state, "running");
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
	// stats of the fake kernel report the requested CPUs.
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
			pattern: /base, alpine, python-node, ffmpeg/,
		},
		{ options: { template: { url: "https://x/a", path: "/a" } }, code: "E_OPTION" },
		{ options: { template: {} }, code: "E_OPTION" },
		{ options: { storage: "weird" }, code: "E_OPTION" },
		{ options: { storage: { name: "bad name" } }, code: "E_OPTION" },
		{ options: { storage: { name: "" } }, code: "E_OPTION" },
		{ options: { net: "sometimes" }, code: "E_OPTION" },
		{ options: { policy: { allow: ["bad*pattern"] } }, code: "E_OPTION" },
		{ options: { onProgress: "yes" }, code: "E_OPTION" },
		{ options: { mounts: [] }, code: "E_OPTION" },
		{ options: { mounts: { "/": {} } }, code: "E_OPTION" },
	];
	for (const { options, code, pattern } of cases) {
		const runtime = new FakeRuntime();
		await rejectsWith(bootWith(runtime, options as BootOptions), code, pattern);
		assert.equal(runtime.checkSupportCalls, 0, `runtime touched for ${JSON.stringify(options)}`);
	}
});

test("alpine template resolves the distro and reports download progress", async () => {
	const runtime = new FakeRuntime({
		downloadEvents: [
			{ loaded: 1_000_000, total: 4_000_000 },
			{ done: true, cached: false },
		],
	});
	const events: ProgressEvent[] = [];
	const vm = await bootWith(runtime, {
		template: "alpine",
		onProgress: (event) => events.push(event),
	});
	assert.equal(runtime.resolveDistroCalls, 1);
	assert.equal(runtime.createKernelOptions[0]?.distro, "/fake/alpine.erofs");
	assert.equal(runtime.createKernelOptions[0]?.memoryMiB, 512);
	assert.equal(vm.info.template, "alpine");
	assert.deepEqual(
		events.map((event) => [event.stage, event.detail]),
		[
			["support", undefined],
			["template", "alpine"],
			["download", "25%"],
			["download", "downloaded"],
			["boot", "alpine"],
			["ready", undefined],
		],
	);
});

test("alpine template reports cached downloads and rejects when the platform cannot resolve it", async () => {
	const cached = new FakeRuntime({
		downloadEvents: [{ done: true, cached: true }, { done: true }],
	});
	const events: ProgressEvent[] = [];
	await bootWith(cached, { template: "alpine", onProgress: (event) => events.push(event) });
	assert.deepEqual(
		events.filter((event) => event.stage === "download").map((event) => event.detail),
		["cached", "downloaded"],
	);

	const webLike = new FakeRuntime({ distro: undefined, noDefaultNet: true });
	await rejectsWith(bootWith(webLike, { template: "alpine" }), "E_TEMPLATE", /template: \{ url/);

	const failing = new FakeRuntime({ distroError: new Error("registry down") });
	await rejectsWith(bootWith(failing, { template: "alpine" }), "E_INTERNAL", /registry down/);
});

test("template { url } and { path } reference distro images directly", async () => {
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

test("BootError stages map to E_UNSUPPORTED / E_BOOT and mount errors to E_IO", async () => {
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
		bootWith(distroErrorRuntime, { template: "alpine" }),
		"E_TEMPLATE",
		/distro|download|image/i,
	);
});

test("storage: persist uses the template name and attaches the prepared data disk", async () => {
	const runtime = new FakeRuntime();
	const disks: DiskSpec[] = [{ kind: "file", path: "/fake/storage/base.img" }];
	runtime.storagePrepareImpl = async () => ({ disks });
	const vm = await bootWith(runtime, { storage: "persist" });
	assert.deepEqual(runtime.storagePrepareCalls, ["base"]);
	assert.deepEqual(runtime.createKernelOptions[0]?.disks, disks);
	assert.equal(vm.info.storage, "base");
	assert.equal(vm.state, "running");
});

test("storage: named storage with alpine cold boot", async () => {
	const runtime = new FakeRuntime();
	const vm = await bootWith(runtime, { template: "alpine", storage: { name: "work" } });
	assert.deepEqual(runtime.storagePrepareCalls, ["work"]);
	assert.deepEqual(runtime.createKernelOptions[0]?.disks, [
		{ kind: "file", path: "/fake/storage/work.img" },
	]);
	assert.equal(runtime.createKernelOptions[0]?.distro, "/fake/alpine.erofs");
	assert.equal(vm.info.storage, "work");
});

test("storage: persist on a runtime without storage fails with E_UNSUPPORTED", async () => {
	const runtime = new FakeRuntime({ supports: { storage: false } });
	await rejectsWith(bootWith(runtime, { storage: "persist" }), "E_UNSUPPORTED", /ephemeral/);
	assert.equal(runtime.createKernelOptions.length, 0);
});

test("storage: prepare errors are wrapped as E_INTERNAL with cause", async () => {
	const runtime = new FakeRuntime({ storagePrepareError: new Error("disk on fire") });
	const error = await rejectsWith(
		bootWith(runtime, { storage: { name: "work" } }),
		"E_INTERNAL",
		/disk on fire/,
	);
	assert.ok(error.cause instanceof Error);
});

// ---------------------------------------------------------------------------
// Ephemeral recipe templates (snapshot cache)
// ---------------------------------------------------------------------------

const PYTHON_NODE_KEY = recipeCacheKey(getRecipe("python-node"), "0.3.0-fake");

test("recipe template (ephemeral): cache miss builds, caches, then restores the snapshot", async () => {
	const runtime = new FakeRuntime();
	const events: ProgressEvent[] = [];
	const vm = await bootWith(runtime, {
		template: "python-node",
		onProgress: (event) => events.push(event),
	});

	assert.equal(runtime.createKernelOptions.length, 2);
	const builderOptions = runtime.createKernelOptions[0] as CreateKernelOptions;
	assert.equal(builderOptions.distro, "/fake/alpine.erofs");
	assert.equal(builderOptions.memoryMiB, 512);
	assert.equal(builderOptions.cpus, 1);
	assert.equal(builderOptions.restore, undefined);
	assert.equal(builderOptions.disks, undefined);
	const builderMounts = builderOptions.mounts as Record<string, unknown>;
	assert.deepEqual(Object.keys(builderMounts), ["/work"], "builder mounts only /work");

	const finalOptions = runtime.createKernelOptions[1] as CreateKernelOptions;
	assert.ok(finalOptions.restore !== undefined);
	assert.equal(finalOptions.restore.fingerprint, "fake-fp");
	assert.equal(finalOptions.distro, "/fake/alpine.erofs");
	assert.equal(finalOptions.memoryMiB, undefined, "memory comes from the snapshot");
	assert.equal(finalOptions.cpus, undefined, "cpus come from the snapshot");
	assert.ok(finalOptions.net !== undefined, "a network device must be present for the snapshot");
	assert.ok(finalOptions.mounts !== undefined && "/work" in finalOptions.mounts);

	const builder = runtime.kernels[0] as FakeKernel;
	const apk = builder.execCalls.find(
		(call) => call.file === "sh" && (call.args[1] ?? "").includes("apk add"),
	);
	assert.ok(apk !== undefined, "apk add must run in the builder");
	assert.equal(apk.options?.user, "root");
	assert.match(apk.args[1] ?? "", /\/etc\/kw-apk-enable && apk add --no-cache python3 nodejs npm/);
	assert.equal(builder.snapshotCalls.length, 1);
	assert.equal(builder.snapshotCalls[0]?.stop, true);

	const cached = runtime.snapshotMap.get(PYTHON_NODE_KEY);
	assert.ok(cached instanceof Uint8Array && cached.byteLength > 0);
	assert.deepEqual(
		events.map((event) => [event.stage, event.detail]),
		[
			["support", undefined],
			["template", "python-node"],
			["install", "python3, nodejs, npm"],
			["snapshot", "python-node"],
			["boot", "python-node"],
			["ready", undefined],
		],
	);
	assert.equal(vm.info.template, "python-node");
	assert.equal(vm.info.memoryMiB, 512);
	assert.equal(vm.info.cpus, 1);
	assert.equal(vm.state, "running");
});

test("recipe template (ephemeral): cache hit restores without building", async () => {
	const runtime = new FakeRuntime();
	runtime.snapshotMap.set(PYTHON_NODE_KEY, encodedFakeSnapshot());
	const events: ProgressEvent[] = [];
	const vm = await bootWith(runtime, {
		template: "python-node",
		onProgress: (event) => events.push(event),
	});
	assert.equal(runtime.createKernelOptions.length, 1);
	const options = runtime.createKernelOptions[0] as CreateKernelOptions;
	assert.ok(options.restore !== undefined);
	assert.equal(runtime.kernels[0]?.execCalls.length, 0);
	assert.deepEqual(stages(events), ["support", "template", "boot", "ready"]);
	assert.equal(vm.info.template, "python-node");
});

test("recipe template (ephemeral): memoryMiB and cpus other than the snapshot's are rejected", async () => {
	const memoryRuntime = new FakeRuntime();
	const err = await rejectsWith(
		bootWith(memoryRuntime, { template: "python-node", memoryMiB: 1024 }),
		"E_OPTION",
		/512 MiB/,
	);
	assert.match(err.hint ?? "", /alpine/);
	assert.equal(memoryRuntime.createKernelOptions.length, 0);

	const cpuRuntime = new FakeRuntime();
	const cpuErr = await rejectsWith(
		bootWith(cpuRuntime, { template: "python-node", cpus: 2 }),
		"E_OPTION",
		/1 CPU/,
	);
	assert.match(cpuErr.hint ?? "", /alpine/);
	assert.equal(cpuRuntime.createKernelOptions.length, 0);
});

test("recipe template (ephemeral): net off needs a cached snapshot, otherwise E_TEMPLATE", async () => {
	const uncached = new FakeRuntime();
	const err = await rejectsWith(
		bootWith(uncached, { template: "python-node", net: "off" }),
		"E_TEMPLATE",
		/vmly template build python-node/,
	);
	assert.match(err.hint ?? "", /network/i);
	assert.equal(uncached.createKernelOptions.length, 0);

	const cached = new FakeRuntime();
	cached.snapshotMap.set(PYTHON_NODE_KEY, encodedFakeSnapshot());
	const vm = await bootWith(cached, { template: "python-node", net: "off" });
	assert.equal(vm.info.network, "off");
	const net = cached.createKernelOptions[0]?.net as NetBackend | undefined;
	assert.ok(net !== undefined, "blocked backend keeps the snapshot device contract");
	let closed: { code?: string } | null | undefined;
	net.connect(
		{ host: "203.0.113.10", port: 80 },
		{
			onConnect() {},
			onData() {},
			onEnd() {},
			onDrain() {},
			onClose(error: Error | null) {
				closed = error as { code?: string } | null;
			},
		},
	);
	await Promise.resolve();
	assert.equal(closed?.code, "ECONNREFUSED");
	await assert.rejects(net.lookup("example.com"), (lookupError: unknown) => {
		assert.equal((lookupError as { code?: string }).code, "ENOTFOUND");
		return true;
	});
});

test("recipe template (ephemeral): install failure throws E_TEMPLATE and stops the builder", async () => {
	const runtime = new FakeRuntime({
		kernelFactory: (options) => new FakeKernel(options),
	});
	runtime.kernelFactory = (options) => {
		const kernel = new FakeKernel(options);
		kernel.execHandler = async (call) => {
			if (call.file === "sh" && (call.args[1] ?? "").includes("apk add")) {
				return {
					stdout: "",
					stderr: "ERROR: unable to select packages: nope",
					exitCode: 2,
					signal: null,
				};
			}
			return ok();
		};
		return kernel;
	};
	const error = await rejectsWith(
		bootWith(runtime, { template: "python-node" }),
		"E_TEMPLATE",
		/unable to select packages/,
	);
	assert.match(error.message, /python-node/);
	assert.match(error.hint ?? "", /network/i);
	assert.equal(runtime.snapshotMap.size, 0);
	assert.equal(runtime.createKernelOptions.length, 1, "no final machine kernel is created");
});

test("recipe template (ephemeral): verification failure throws E_TEMPLATE", async () => {
	const runtime = new FakeRuntime();
	const originalFactory = runtime.kernelFactory;
	runtime.kernelFactory = (options, index) => {
		const kernel = originalFactory ? originalFactory(options, index) : new FakeKernel(options);
		kernel.execHandler = async (call) => {
			const cmd = call.file === "sh" ? (call.args[1] ?? "") : "";
			if (cmd.includes("node -e 'console.log(6*7)'")) {
				return ok("nope\n");
			}
			if (cmd.includes("python3 -c 'print(6*7)'")) {
				return ok("42\n");
			}
			if (cmd.includes("apk add")) {
				return ok();
			}
			return ok();
		};
		return kernel;
	};
	const error = await rejectsWith(
		bootWith(runtime, { template: "python-node" }),
		"E_TEMPLATE",
		/verification failed/,
	);
	assert.match(error.message, /node -e/);
	assert.equal(runtime.snapshotMap.size, 0);
});

test("recipe template (ephemeral): invalid cached bytes fail with E_TEMPLATE", async () => {
	const runtime = new FakeRuntime();
	runtime.snapshotMap.set(PYTHON_NODE_KEY, new Uint8Array([1, 2, 3, 4]));
	await rejectsWith(bootWith(runtime, { template: "python-node" }), "E_TEMPLATE", /invalid/);
	assert.equal(runtime.createKernelOptions.length, 0);
});

test("recipe template (ephemeral): cache read/write failures are surfaced", async () => {
	const readFail = new FakeRuntime({ snapshotGetError: new Error("EACCES") });
	await rejectsWith(bootWith(readFail, { template: "python-node" }), "E_TEMPLATE", /EACCES/);

	const writeFail = new FakeRuntime({ snapshotPutError: new Error("ENOSPC") });
	const error = await rejectsWith(
		bootWith(writeFail, { template: "python-node" }),
		"E_IO",
		/ENOSPC/,
	);
	assert.ok(error.cause instanceof Error);
	assert.equal(writeFail.createKernelOptions.length, 1, "restore must not run when caching failed");
});

test("recipe template on a runtime without snapshot templates fails with E_TEMPLATE", async () => {
	const runtime = new FakeRuntime({
		name: "web",
		supports: { snapshotTemplates: false, storage: false, hostEndpoints: false },
		noDefaultNet: true,
		distro: undefined,
	});
	const error = await rejectsWith(
		bootWith(runtime, { template: "python-node" }),
		"E_TEMPLATE",
		/not available on web/,
	);
	assert.match(error.hint ?? "", /\{ url/);
});

test("recipe template snapshot restore failure maps to E_TEMPLATE", async () => {
	const runtime = new FakeRuntime();
	runtime.snapshotMap.set(PYTHON_NODE_KEY, encodedFakeSnapshot());
	runtime.kernelFactory = () => {
		throw new BootError("boot", "snapshot fingerprint mismatch");
	};
	const error = await rejectsWith(
		bootWith(runtime, { template: "python-node" }),
		"E_TEMPLATE",
		/fingerprint mismatch/,
	);
	assert.match(error.hint ?? "", /cached template/i);
});

// ---------------------------------------------------------------------------
// Persistent recipe templates (data disk init)
// ---------------------------------------------------------------------------

test("recipe template (persist): first boot installs into the data disk and records a marker", async () => {
	const runtime = new FakeRuntime({
		kernelFactory: (options) => {
			const kernel = new FakeKernel(options);
			kernel.execHandler = markerAwareHandler();
			return kernel;
		},
	});
	const events: ProgressEvent[] = [];
	const vm = await bootWith(runtime, {
		template: "python-node",
		storage: "persist",
		onProgress: (event) => events.push(event),
	});

	assert.equal(runtime.createKernelOptions.length, 1);
	const options = runtime.createKernelOptions[0] as CreateKernelOptions;
	assert.equal(options.distro, "/fake/alpine.erofs");
	assert.equal(options.memoryMiB, 512);
	assert.deepEqual(options.disks, [{ kind: "file", path: "/fake/storage/python-node.img" }]);
	assert.deepEqual(runtime.storagePrepareCalls, ["python-node"]);

	const kernel = runtime.kernels[0] as FakeKernel;
	const apk = kernel.execCalls.find(
		(call) => call.file === "sh" && (call.args[1] ?? "").includes("apk add"),
	);
	assert.ok(apk !== undefined);
	assert.equal(apk.options?.user, "root");
	assert.deepEqual(kernel.markerTemplates, ["python-node"]);
	assert.deepEqual(
		events.map((event) => [event.stage, event.detail]),
		[
			["support", undefined],
			["template", "python-node"],
			["boot", "python-node"],
			["install", "python3, nodejs, npm"],
			["ready", undefined],
		],
	);
	assert.equal(vm.info.storage, "python-node");
	assert.equal(vm.info.template, "python-node");
	assert.equal(vm.state, "running");
});

test("recipe template (persist): a marked storage skips installation", async () => {
	const runtime = new FakeRuntime({
		kernelFactory: (options) => {
			const kernel = new FakeKernel(options);
			kernel.markerTemplates = ["python-node"];
			kernel.execHandler = markerAwareHandler();
			return kernel;
		},
	});
	const events: ProgressEvent[] = [];
	await bootWith(runtime, {
		template: "python-node",
		storage: "persist",
		onProgress: (event) => events.push(event),
	});
	const kernel = runtime.kernels[0] as FakeKernel;
	assert.equal(
		kernel.execCalls.some((call) => (call.args[1] ?? "").includes("apk add")),
		false,
	);
	assert.deepEqual(stages(events), ["support", "template", "boot", "ready"]);
});

test("recipe template (persist): named storage accumulates packages and allows cold options", async () => {
	const runtime = new FakeRuntime({
		kernelFactory: (options) => {
			const kernel = new FakeKernel(options);
			kernel.markerTemplates = ["python-node"];
			kernel.execHandler = markerAwareHandler();
			return kernel;
		},
	});
	const events: ProgressEvent[] = [];
	const vm = await bootWith(runtime, {
		template: "ffmpeg",
		storage: { name: "work" },
		memoryMiB: 1024,
		cpus: 2,
		onProgress: (event) => events.push(event),
	});
	const options = runtime.createKernelOptions[0] as CreateKernelOptions;
	assert.equal(options.memoryMiB, 1024);
	assert.equal(options.cpus, 2);
	assert.deepEqual(options.disks, [{ kind: "file", path: "/fake/storage/work.img" }]);
	const kernel = runtime.kernels[0] as FakeKernel;
	assert.ok(
		kernel.execCalls.some((call) => (call.args[1] ?? "").includes("apk add --no-cache ffmpeg")),
	);
	assert.deepEqual(kernel.markerTemplates, ["ffmpeg", "python-node"]);
	assert.ok(events.some((event) => event.stage === "install" && event.detail === "ffmpeg"));
	assert.equal(vm.info.storage, "work");
});

test("recipe template (persist): network off with a fresh storage fails cleanly and stops the kernel", async () => {
	const runtime = new FakeRuntime({
		kernelFactory: (options) => {
			const kernel = new FakeKernel(options);
			kernel.execHandler = markerAwareHandler();
			return kernel;
		},
	});
	const error = await rejectsWith(
		bootWith(runtime, { template: "python-node", storage: { name: "fresh" }, net: "off" }),
		"E_TEMPLATE",
		/network is off/,
	);
	assert.match(error.hint ?? "", /network/i);
	const kernel = runtime.kernels[0] as FakeKernel;
	assert.equal(kernel.stopCalls >= 1, true, "kernel must be stopped after a failed init");
});

test("recipe template (persist): install failure stops the kernel and maps to E_TEMPLATE", async () => {
	const runtime = new FakeRuntime({
		kernelFactory: (options) => {
			const kernel = new FakeKernel(options);
			kernel.execHandler = async (call, k) => {
				if (call.file === "sh" && (call.args[1] ?? "").includes("apk add")) {
					return { stdout: "", stderr: "network unreachable", exitCode: 1, signal: null };
				}
				return markerAwareHandler()(call, k);
			};
			return kernel;
		},
	});
	await rejectsWith(
		bootWith(runtime, { template: "python-node", storage: "persist" }),
		"E_TEMPLATE",
		/network unreachable/,
	);
	const kernel = runtime.kernels[0] as FakeKernel;
	assert.equal(kernel.stopCalls >= 1, true);
	assert.equal(kernel.markerTemplates, undefined);
});

test("boot() rejects unknown options, storage extras and policy typos", async () => {
	const cases: { options: unknown; code: string; pattern: RegExp }[] = [
		{
			options: { memryMiB: 1024 },
			code: "E_OPTION",
			pattern: /unknown boot option\(s\): memryMiB/,
		},
		{
			options: { storage: { name: "work", size: 1 } },
			code: "E_OPTION",
			pattern: /unknown storage field/,
		},
		{
			options: { policy: { allows: ["example.com"] } },
			code: "E_OPTION",
			pattern: /unknown policy field/,
		},
	];
	for (const entry of cases) {
		const runtime = new FakeRuntime();
		await rejectsWith(bootWith(runtime, entry.options as BootOptions), entry.code, entry.pattern);
		assert.equal(runtime.checkSupportCalls, 0);
	}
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
	const pending = bootWith(runtime, { template: "alpine", signal: controller.signal });
	setTimeout(() => controller.abort(), 15);
	await rejectsWith(pending, "E_ABORTED");
	assert.equal(runtime.createKernelOptions.length, 0);
});

test("ephemeral recipe builds use the configured net backend and policy", async () => {
	const innerLookups: string[] = [];
	const inner: NetBackend = {
		connect: () => {
			throw new Error("not used");
		},
		lookup(name) {
			innerLookups.push(name);
			return Promise.resolve(["203.0.113.5"]);
		},
	};
	// No default network: the custom backend must be used for the build.
	const runtime = new FakeRuntime({ noDefaultNet: true });
	const vm = await bootWith(runtime, { template: "python-node", net: inner });
	try {
		assert.equal(runtime.createKernelOptions.length, 2);
		const builderNet = runtime.createKernelOptions[0]?.net as NetBackend | undefined;
		const finalNet = runtime.createKernelOptions[1]?.net as NetBackend | undefined;
		assert.ok(
			builderNet !== undefined && builderNet !== inner,
			"builder gets a managed facade of the user's backend",
		);
		assert.ok(finalNet !== undefined && finalNet !== builderNet);
		assert.deepEqual(await builderNet.lookup("example.com"), ["203.0.113.5"]);
		assert.deepEqual(innerLookups, ["example.com"]);
		builderNet.close?.();
		assert.deepEqual(await finalNet.lookup("example.org"), ["203.0.113.5"]);
	} finally {
		await vm.stop();
	}

	// The policy wraps the builder's network as well.
	const policyRuntime = new FakeRuntime();
	const events: ProgressEvent[] = [];
	const policyVm = await bootWith(policyRuntime, {
		template: "python-node",
		policy: { allow: ["example.com"] },
		onProgress: (event) => events.push(event),
	});
	try {
		const rawDefault = policyRuntime.defaultBackends[0];
		const builderNet = policyRuntime.createKernelOptions[0]?.net;
		assert.ok(
			builderNet !== undefined && builderNet !== rawDefault,
			"builder net must be policy-wrapped",
		);
	} finally {
		await policyVm.stop();
	}
});

test("packet: a user-supplied backend is not closed by the kernel and survives restore/reset", async () => {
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
	const vm = await bootWith(runtime, { template: "alpine", net: backend });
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
	await vm.stop();
});
