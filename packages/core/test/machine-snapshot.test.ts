import assert from "node:assert/strict";
import { test } from "node:test";
import { BootError, type CreateKernelOptions } from "unkernel";
import { createNocket, MachineError, type ProgressEvent } from "../src/index.ts";
import { STOP_GRACE_MS } from "../src/machine.ts";
import {
	encodedFakeSnapshot,
	FakeKernel,
	FakeRuntime,
	makeFakeSnapshot,
} from "./helpers/fake-runtime.ts";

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

test("snapshot() stops the machine, encodes state and reports its metadata", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ memoryMiB: 1024, cpus: 2 });
	const kernel = runtime.kernels[0] as FakeKernel;
	const snap = await vm.snapshot();
	assert.equal(kernel.snapshotCalls.length, 1);
	assert.equal(kernel.snapshotCalls[0]?.stop, true);
	assert.equal(vm.state, "stopped");
	assert.ok(snap.bytes instanceof Uint8Array);
	assert.ok(snap.bytes.byteLength > 0);
	assert.equal(snap.fingerprint, "fake-fp");
	assert.equal(snap.memoryMiB, 2, "fake snapshots carry 2 MiB of memory");
	assert.equal(snap.cpus, 1, "fake snapshot reports one CPU");
	await rejectsWith(vm.snapshot(), "E_OPTION", /machine is stopped/);
	assert.equal(kernel.stopCalls, 0, "snapshot({ stop: true }) does not force-stop");
});

test("snapshot() failures map to E_SNAPSHOT and leave the machine running with its lease", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ storage: { name: "work" } });
	const kernel = runtime.kernels[0] as FakeKernel;
	kernel.snapshotHandler = () =>
		Promise.reject(
			new Error(
				"snapshot: disk wdb: /data.img keeps its writes in memory only, and a snapshot does not save them",
			),
		);
	const error = await rejectsWith(vm.snapshot(), "E_SNAPSHOT", /keeps its writes in memory only/);
	assert.match(error.hint ?? "", /in-memory disks/);
	assert.equal(vm.state, "running");
	assert.equal(kernel.exitedSettled, false);
	assert.equal(runtime.leases[0]?.released, false, "the lease is kept when snapshot fails");
	assert.equal(runtime.activeLeaseNames.has("work"), true);
	await vm.exec("echo still-alive");
	await vm.stop();
	assert.equal(runtime.leases[0]?.released, true);
});

test("restore() resumes from a Snapshot or its bytes with the same devices and mounts", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine", memoryMiB: 1024, cpus: 2 });
	const first = runtime.kernels[0] as FakeKernel;
	const snap = await vm.snapshot();
	await vm.restore(snap);
	assert.equal(vm.state, "running");
	assert.equal(runtime.createKernelOptions.length, 2);
	const restoreOptions = runtime.createKernelOptions[1] as CreateKernelOptions;
	assert.ok(restoreOptions.restore !== undefined);
	assert.equal(restoreOptions.restore.fingerprint, "fake-fp");
	assert.equal(restoreOptions.distro, "/fake/alpine.erofs");
	assert.equal(restoreOptions.memoryMiB, undefined, "memory comes from the snapshot");
	assert.equal(restoreOptions.cpus, undefined, "cpus come from the snapshot");
	assert.ok(restoreOptions.net !== undefined);
	assert.notEqual(restoreOptions.net, first.options.net, "restore builds a fresh backend");
	assert.equal(restoreOptions.mounts, first.options.mounts, "mounts are reused");
	await vm.exec("echo back");
	const second = runtime.kernels[1] as FakeKernel;
	assert.equal(second.execCalls.at(-1)?.file, "sh");

	// Restoring from raw bytes works too, and a running machine is stopped first.
	await vm.restore(snap.bytes);
	const third = runtime.kernels[2] as FakeKernel;
	assert.equal(second.stopCalls, 1, "restore while running stops the current kernel");
	assert.equal(second.exitedSettled, true);
	assert.ok(third.options.restore !== undefined);
});

test("restore() reacquires the storage lease and reopens the same disk", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine", storage: { name: "work" } });
	assert.equal(runtime.leases.length, 1);
	const snap = await vm.snapshot();
	assert.equal(runtime.leases[0]?.released, true, "snapshot releases the storage lease");
	assert.equal(runtime.activeLeaseNames.size, 0);
	await vm.restore(snap);
	assert.equal(runtime.leases.length, 2);
	assert.equal(runtime.leases[1]?.released, false);
	assert.equal(runtime.activeLeaseNames.has("work"), true);
	assert.deepEqual(
		runtime.storageCalls.map((call) => [call.op, call.name]),
		[
			["open", "work"],
			["open", "work"],
		],
	);
	assert.deepEqual(runtime.storageCalls[1]?.create, {
		base: "alpine",
		template: "@nocket/alpine",
	});
	const restoreOptions = runtime.createKernelOptions[1] as CreateKernelOptions;
	assert.deepEqual(restoreOptions.disks, [{ kind: "file", path: "/fake/storage/work.img" }]);
	assert.equal(restoreOptions.distro, "/fake/alpine.erofs");
	assert.equal(runtime.storageRecords.size, 1);
	await vm.stop();
	assert.equal(runtime.leases[1]?.released, true);
});

test("restore() surfaces E_STORAGE when the storage is in use, without leaking leases", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine", storage: { name: "work" } });
	const snap = await vm.snapshot();
	runtime.lockedByOther.add("work");
	const error = await rejectsWith(vm.restore(snap), "E_STORAGE", /in use/);
	assert.match(error.hint ?? "", /another storage name/);
	assert.equal(vm.state, "stopped");
	assert.equal(runtime.kernels.length, 1, "no kernel is created when the storage cannot be opened");
	assert.equal(runtime.leases.length, 1);
	assert.equal(runtime.activeLeaseNames.size, 0);
});

test("restore() releases the reacquired lease when building the network backend throws", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine", storage: { name: "work" } });
	const snap = await vm.snapshot();
	runtime.defaultNet = () => {
		throw new Error("network backend exploded");
	};
	const error = await rejectsWith(vm.restore(snap), "E_INTERNAL", /network backend exploded/);
	assert.ok(error.cause instanceof Error);
	assert.equal(vm.state, "stopped");
	assert.equal(runtime.kernels.length, 1, "no kernel is created when the backend cannot be built");
	assert.equal(runtime.leases.length, 2);
	assert.equal(runtime.leases[1]?.released, true);
	assert.equal(runtime.activeLeaseNames.size, 0);
});

test("restore() releases the reacquired lease when the kernel cannot be created", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine", storage: { name: "work" } });
	const snap = await vm.snapshot();
	runtime.kernelFactory = () => {
		throw new BootError("boot", "snapshot has a different device set");
	};
	await rejectsWith(vm.restore(snap), "E_SNAPSHOT", /different device set/);
	assert.equal(runtime.leases.length, 2);
	assert.equal(runtime.leases[1]?.released, true);
	assert.equal(runtime.activeLeaseNames.size, 0);
	assert.equal(vm.state, "stopped");
});

test("a guest exit releases the storage lease", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine", storage: { name: "work" } });
	assert.equal(runtime.activeLeaseNames.has("work"), true);
	(runtime.kernels[0] as FakeKernel).exit("halt");
	await new Promise<void>((resolve) => setImmediate(resolve));
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(vm.state, "stopped");
	assert.equal(runtime.leases[0]?.released, true);
	assert.equal(runtime.activeLeaseNames.size, 0);
});

test("stop() after a natural guest exit waits for the in-flight lease release", async () => {
	let unlock!: () => void;
	const gate = new Promise<void>((resolve) => {
		unlock = resolve;
	});
	const runtime = new FakeRuntime({ leaseReleaseGate: gate });
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine", storage: { name: "work" } });
	(runtime.kernels[0] as FakeKernel).exit("halt");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(vm.state, "stopped");
	assert.equal(runtime.leases[0]?.released, false, "release is still pending");
	let stopped = false;
	const stopping = vm.stop().then(() => {
		stopped = true;
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(stopped, false, "stop() must wait for the lease release");
	unlock();
	await stopping;
	assert.equal(stopped, true);
	assert.equal(runtime.leases[0]?.released, true);
	assert.equal(runtime.activeLeaseNames.size, 0);
});

test("restore() updates info from the restored kernel", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	const external = encodedFakeSnapshot({ cpus: 2, fingerprint: "other-fp" });
	runtime.kernelFactory = (options) => {
		const kernel = new FakeKernel(options);
		kernel.statsCpus = 2;
		return kernel;
	};
	await vm.restore(external);
	assert.equal(vm.info.cpus, 2);
	assert.equal(vm.state, "running");
	assert.equal((runtime.kernelFactory as unknown) !== undefined, true);
});

test("restore() validates input, decodes errors and maps boot failures to E_SNAPSHOT", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	await rejectsWith(vm.restore(42 as never), "E_OPTION", /Snapshot or its encoded bytes/);
	await rejectsWith(vm.restore({ bytes: "nope" } as never), "E_OPTION");
	await rejectsWith(vm.restore(new Uint8Array([1, 2, 3])), "E_SNAPSHOT", /invalid snapshot data/);

	const snap = await vm.snapshot();
	runtime.kernelFactory = () => {
		throw new BootError(
			"boot",
			"snapshot: the snapshot has a network device, which this machine is not given",
		);
	};
	const error = await rejectsWith(vm.restore(snap), "E_SNAPSHOT", /network device/);
	assert.match(error.hint ?? "", /same engine, devices/);
	assert.equal(vm.state, "stopped");
});

test("restore() maps mount failures during restore to E_SNAPSHOT", async () => {
	const { MountError } = await import("unkernel");
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	const snap = await vm.snapshot();
	runtime.kernelFactory = () => {
		throw new MountError("ETIMEDOUT", "mount timed out");
	};
	await rejectsWith(vm.restore(snap), "E_SNAPSHOT", /mount timed out/);
});

test("reset() reboots with the original options while keeping host mounts and storage", async () => {
	const runtime = new FakeRuntime({ cacheDir: "/tmp/cache" });
	const { Machine } = createNocket(runtime);
	const events: ProgressEvent[] = [];
	const vm = await Machine.boot({
		template: "alpine",
		memoryMiB: 1024,
		cpus: 2,
		storage: { name: "work" },
		mounts: { "/data": { "a.txt": "A" } },
		onProgress: (event) => events.push(event),
	});
	const before = events.length;
	await vm.fs.write("/work/persist.txt", "host data");
	const first = runtime.kernels[0] as FakeKernel;
	const endpoint = await vm.expose(3000);
	assert.ok(endpoint.port === 3000);
	events.length = 0;

	await vm.reset();
	assert.equal(vm.state, "running");
	assert.equal(runtime.createKernelOptions.length, 2);
	const second = runtime.createKernelOptions[1] as CreateKernelOptions;
	assert.equal(second.distro, "/fake/alpine.erofs");
	assert.equal(second.memoryMiB, 1024);
	assert.equal(second.cpus, 2);
	assert.deepEqual(second.disks, [{ kind: "file", path: "/fake/storage/work.img" }]);
	assert.ok(second.net !== undefined && second.net !== first.options.net);
	assert.equal(second.mounts, first.options.mounts, "mount instances survive reset");
	assert.equal(await vm.fs.readText("/work/persist.txt"), "host data");
	assert.deepEqual(
		runtime.storageCalls.map((call) => [call.op, call.name]),
		[
			["open", "work"],
			["open", "work"],
		],
	);
	assert.equal(runtime.leases.length, 2);
	assert.equal(runtime.leases[0]?.released, true, "reset releases the old lease");
	assert.equal(runtime.leases[1]?.released, false);
	assert.equal(runtime.activeLeaseNames.has("work"), true);
	assert.equal(
		events.map((event) => event.stage).join(","),
		"template,boot,ready",
		"boot progress repeats for the new boot",
	);
	assert.equal(events[0]?.detail, "@nocket/alpine");
	assert.equal(first.stopCalls >= 1, true);
	assert.equal(before > 0, true);
	assert.equal(runtime.kernels.length, 2);
});

test("reset() works after stop or snapshot, and failures leave the machine stopped", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	await vm.stop();
	await vm.reset();
	assert.equal(vm.state, "running");
	assert.equal(runtime.kernels.length, 2);

	// Second reset: make the next createKernel fail.
	let calls = 0;
	runtime.kernelFactory = (options) => {
		calls++;
		if (calls >= 1) {
			throw new BootError("boot", "no memory");
		}
		return new FakeKernel(options);
	};
	await rejectsWith(vm.reset(), "E_BOOT", /no memory/);
	assert.equal(vm.state, "stopped");
	assert.equal((runtime.kernels[1] as FakeKernel).stopCalls >= 1, true);
});

test("a failed reset() with storage releases both leases", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine", storage: { name: "work" } });
	runtime.kernelFactory = () => {
		throw new BootError("boot", "no memory");
	};
	await rejectsWith(vm.reset(), "E_BOOT", /no memory/);
	assert.equal(vm.state, "stopped");
	assert.equal(runtime.leases.length, 2);
	assert.equal(runtime.leases[0]?.released, true, "old lease released by halt");
	assert.equal(runtime.leases[1]?.released, true, "failed boot releases the new lease");
	assert.equal(runtime.activeLeaseNames.size, 0);
});

test("reset() on a storage resumed without a template keeps its template", async () => {
	const runtime = new FakeRuntime({
		storageRecords: { work: { name: "work", base: "alpine", template: "@nocket/alpine" } },
	});
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ storage: { name: "work" } });
	assert.equal(vm.info.template, "@nocket/alpine");
	await vm.reset();
	assert.equal(vm.state, "running");
	assert.equal(vm.info.template, "@nocket/alpine");
	assert.equal(runtime.kernels.length, 2);
	assert.equal(runtime.createKernelOptions[1]?.distro, "/fake/alpine.erofs");
	assert.equal(runtime.resolveDistroCalls, 2);
	assert.equal(runtime.leases.length, 2);
	assert.equal(runtime.leases[0]?.released, true);
	assert.equal(runtime.leases[1]?.released, false);
});

test("a machine that exits on its own can be restored from its last snapshot", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	const snap = await vm.snapshot();
	await vm.restore(snap);
	(runtime.kernels[1] as FakeKernel).exit("panic");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(vm.state, "stopped");
	await vm.restore(snap);
	assert.equal(vm.state, "running");
});

test("fake kernel snapshot helper produces decodable bytes", () => {
	const bytes = encodedFakeSnapshot({ cpus: 4 });
	assert.ok(bytes.byteLength > 0);
	const snap = makeFakeSnapshot();
	assert.equal(snap.version, 1);
});

test("restore() waits for an in-flight stop() instead of racing it", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	const snap = await vm.snapshot();
	await vm.restore(snap);
	assert.equal(runtime.kernels.length, 2);
	const k1 = runtime.kernels[1] as FakeKernel;
	k1.execOnPoweroff = false;
	const stopPromise = vm.stop();
	await new Promise<void>((resolve) => setImmediate(resolve));
	const restorePromise = vm.restore(snap);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(runtime.kernels.length, 2, "restore must wait until stop finishes");
	t.mock.timers.tick(STOP_GRACE_MS);
	await stopPromise;
	await restorePromise;
	assert.equal(runtime.kernels.length, 3);
	assert.equal(k1.stopCalls, 1);
	assert.equal(vm.state, "running");
	await vm.stop();
});

test("reset() during an in-flight stop() runs after it, not over it", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	const k0 = runtime.kernels[0] as FakeKernel;
	k0.execOnPoweroff = false;
	const stopPromise = vm.stop();
	await new Promise<void>((resolve) => setImmediate(resolve));
	const resetPromise = vm.reset();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(runtime.kernels.length, 1);
	t.mock.timers.tick(STOP_GRACE_MS);
	await Promise.all([stopPromise, resetPromise]);
	assert.equal(runtime.kernels.length, 2);
	assert.equal(k0.stopCalls, 1);
	assert.equal(vm.state, "running");
	await vm.stop();
});
