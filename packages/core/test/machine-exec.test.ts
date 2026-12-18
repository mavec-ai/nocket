import assert from "node:assert/strict";
import { test } from "node:test";
import { type MemoryFs, PtyError } from "unkernel";
import { createNocket, MachineError } from "../src/index.ts";
import { STOP_GRACE_MS } from "../src/machine.ts";
import {
	createFakePty,
	createFakeSubprocess,
	type FakeKernel,
	FakeRuntime,
	type FakeRuntimeOptions,
} from "./helpers/fake-runtime.ts";

function machineWith(options: FakeRuntimeOptions = {}) {
	const runtime = new FakeRuntime(options);
	const { Machine } = createNocket(runtime);
	return { runtime, Machine };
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

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// exec
// ---------------------------------------------------------------------------

test("exec(string) runs sh -lc with cwd /work by default and returns the result", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	kernel.execHandler = () => ({ stdout: "hi\n", stderr: "warn\n", exitCode: 3, signal: null });
	const result = await vm.exec("echo hi");
	assert.deepEqual(result, { stdout: "hi\n", stderr: "warn\n", exitCode: 3, signal: null });
	assert.equal(kernel.execCalls.length, 1);
	assert.equal(kernel.execCalls[0]?.file, "sh");
	assert.deepEqual(kernel.execCalls[0]?.args, ["-lc", "echo hi"]);
	assert.deepEqual(kernel.execCalls[0]?.options, { cwd: "/work" });
});

test("exec(file, args, options) passes every option through", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const input = new Uint8Array([1, 2, 3]);
	const result = await vm.exec("python3", ["-c", "print(1)"], {
		cwd: "/tmp",
		env: { A: "1" },
		user: "root",
		input,
	});
	assert.deepEqual(result, { stdout: "", stderr: "", exitCode: 0, signal: null });
	const call = kernel.execCalls[0];
	assert.equal(call?.file, "python3");
	assert.deepEqual(call?.args, ["-c", "print(1)"]);
	assert.deepEqual(call?.options, { cwd: "/tmp", env: { A: "1" }, user: "root", input });
});

test("exec passes maxOutputBytes to the engine as maxBuffer", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const result = await vm.exec("sh", ["-c", "cat big"], { maxOutputBytes: 2048 });
	assert.deepEqual(result, { stdout: "", stderr: "", exitCode: 0, signal: null });
	assert.deepEqual(kernel.execCalls[0]?.options, { cwd: "/work", maxBuffer: 2048 });
});

test("exec maps an output-limit kill to E_IO with the limit and spawn() in the hint", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	kernel.execHandler = () => {
		throw new PtyError("ENOBUFS", "output too large");
	};
	const error = await rejectsWith(
		vm.exec("sh", ["-c", "yes"], { maxOutputBytes: 4096 }),
		"E_IO",
		/exceeded the limit/,
	);
	assert.match(error.hint ?? "", /4096 bytes/);
	assert.match(error.hint ?? "", /spawn\(\)/);
	const fallback = await rejectsWith(vm.exec("sh", ["-c", "yes"]), "E_IO", /exceeded the limit/);
	assert.match(fallback.hint ?? "", /64 MiB/);
});

test("exec validates commands and options", async () => {
	const { Machine } = machineWith();
	const vm = await Machine.boot();
	await rejectsWith(vm.exec(""), "E_OPTION", /non-empty string/);
	await rejectsWith(vm.exec(42 as never), "E_OPTION");
	await rejectsWith(vm.exec("ls", [1 as never]), "E_OPTION", /string/);
	await rejectsWith(vm.exec("ls", ["-l"], { cwd: "relative" }), "E_OPTION", /absolute/);
	await rejectsWith(vm.exec("ls", ["-l"], { cwd: "" }), "E_OPTION");
	await rejectsWith(vm.exec("ls", ["-l"], { env: { A: 1 as never } }), "E_OPTION", /string values/);
	await rejectsWith(vm.exec("ls", ["-l"], { user: -1 }), "E_OPTION", /user/);
	await rejectsWith(vm.exec("ls", ["-l"], { user: "" }), "E_OPTION");
	await rejectsWith(vm.exec("ls", ["-l"], { input: 5 as never }), "E_OPTION", /input/);
	await rejectsWith(vm.exec("ls", ["-l"], { maxOutputBytes: 0 }), "E_OPTION", /maxOutputBytes/);
	await rejectsWith(vm.exec("ls", ["-l"], { maxOutputBytes: -5 }), "E_OPTION", /maxOutputBytes/);
	await rejectsWith(vm.exec("ls", ["-l"], { maxOutputBytes: 1.5 }), "E_OPTION", /maxOutputBytes/);
	await rejectsWith(
		vm.exec("ls", ["-l"], { maxOutputBytes: Number.NaN }),
		"E_OPTION",
		/maxOutputBytes/,
	);
	await rejectsWith(
		vm.exec("ls", ["-l"], { maxOutputBytes: Number.POSITIVE_INFINITY }),
		"E_OPTION",
		/maxOutputBytes/,
	);
	await rejectsWith(
		vm.exec("ls", ["-l"], { maxOutputBytes: Number.MAX_SAFE_INTEGER + 1 }),
		"E_OPTION",
		/maxOutputBytes/,
	);
	await rejectsWith(
		vm.exec("ls", ["-l"], { maxOutputBytes: "1024" as never }),
		"E_OPTION",
		/maxOutputBytes/,
	);
	await rejectsWith(vm.exec("ls", ["-l"], { timeout: 0 }), "E_OPTION", /timeout/);
	await rejectsWith(vm.exec("ls", ["-l"], { timeout: Number.NaN }), "E_OPTION");
	await rejectsWith(vm.exec("ls", ["-l"], { signal: {} as never }), "E_OPTION", /AbortSignal/);
	await rejectsWith(vm.exec("ls", ["-l"], { nope: true } as never), "E_OPTION", /unknown option/);
	await rejectsWith(vm.exec("ls", undefined as never, {} as never), "E_OPTION", /third argument/);
	await rejectsWith(vm.exec("ls", "bad" as never), "E_OPTION", /options must be an object/);
	await rejectsWith(vm.exec("ls", ["-l"], { cwd: "/work\0x" }), "E_OPTION", /NUL/);
	await rejectsWith(vm.exec("ls", ["-l"], { env: { A: "bad\0" } }), "E_OPTION", /env/);
	await rejectsWith(vm.exec("ls", ["-l"], { env: { "A=B": "1" } }), "E_OPTION", /env/);
});

test("exec with an already aborted signal never starts the program", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const controller = new AbortController();
	controller.abort();
	await rejectsWith(vm.exec("echo", ["hi"], { signal: controller.signal }), "E_ABORTED");
	assert.equal(
		kernel.execCalls.length,
		0,
		"no guest program may be spawned for a pre-aborted signal",
	);
});

test("exec maps kernel errors to typed MachineErrors", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const cases: { error: unknown; code: string; pattern: RegExp }[] = [
		{
			error: new PtyError("EREMOTE", "kwtty: exec nope: No such file or directory", undefined, {
				stage: "exec",
				guestCode: "ENOENT",
			}),
			code: "E_NOT_FOUND",
			pattern: /command not found: nope/,
		},
		{
			error: new PtyError(
				"EREMOTE",
				"kwtty: chdir /missing: No such file or directory",
				undefined,
				{
					stage: "chdir",
					guestCode: "ENOENT",
				},
			),
			code: "E_NOT_FOUND",
			pattern: /working directory not found/,
		},
		{
			error: new PtyError("EREMOTE", "kwtty: no user ghost", undefined, { stage: "user" }),
			code: "E_OPTION",
			pattern: /unknown guest user: ghost/,
		},
		{
			error: new PtyError("EREMOTE", "kwtty: something odd", undefined, { stage: "exec" }),
			code: "E_IO",
			pattern: /something odd/,
		},
		{ error: new PtyError("ETIMEDOUT", "timeout"), code: "E_TIMEOUT", pattern: /did not respond/ },
		{ error: new PtyError("ENODEV", "no vsock"), code: "E_UNSUPPORTED", pattern: /vsock/ },
		{ error: new PtyError("ENOBUFS", "too much"), code: "E_IO", pattern: /spawn\(\)/ },
		{ error: new PtyError("ECONNREFUSED", "refused"), code: "E_NETWORK", pattern: /refused/ },
		{ error: new PtyError("ENOENT", "gone"), code: "E_NOT_FOUND", pattern: /gone/ },
		{ error: new PtyError("EPROTO", "proto"), code: "E_NETWORK", pattern: /proto/ },
		{ error: new Error("surprise"), code: "E_INTERNAL", pattern: /surprise/ },
	];
	for (const entry of cases) {
		kernel.execHandler = () => Promise.reject(entry.error);
		const error = await rejectsWith(vm.exec("nope", []), entry.code, entry.pattern);
		assert.ok(error.cause !== undefined || entry.code === "E_INTERNAL");
	}
});

test("exec timeout aborts the command and maps to E_TIMEOUT", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	let seenSignal: AbortSignal | undefined;
	kernel.execHandler = (call) =>
		new Promise((_resolve, reject) => {
			seenSignal = call.options?.signal as AbortSignal | undefined;
			seenSignal?.addEventListener("abort", () => reject(new PtyError("ABORTED", "aborted")));
		});
	const error = await rejectsWith(vm.exec("sleep 10", { timeout: 20 }), "E_TIMEOUT", /timed out/);
	assert.match(error.hint ?? "", /timeout/);
	assert.ok(seenSignal instanceof AbortSignal);
	assert.equal(seenSignal.aborted, true);
});

test("exec external abort maps to E_ABORTED (and an already aborted signal rejects at once)", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	kernel.execHandler = (call) =>
		new Promise((_resolve, reject) => {
			const signal = call.options?.signal as AbortSignal | undefined;
			if (signal?.aborted === true) {
				reject(new PtyError("ABORTED", "aborted"));
				return;
			}
			signal?.addEventListener("abort", () => reject(new PtyError("ABORTED", "aborted")));
		});
	const controller = new AbortController();
	const pending = vm.exec("sleep 10", { signal: controller.signal });
	setTimeout(() => controller.abort(), 10);
	await rejectsWith(pending, "E_ABORTED");

	const already = new AbortController();
	already.abort();
	await rejectsWith(vm.exec("sleep 10", { signal: already.signal }), "E_ABORTED");
});

test("exec on a stopped machine fails with E_OPTION, and a guest poweroff flips the state", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	kernel.exit("halt");
	await tick();
	assert.equal(vm.state, "stopped");
	await rejectsWith(vm.exec("echo hi"), "E_OPTION", /machine is stopped/);
	await rejectsWith(vm.spawn("echo", ["hi"]), "E_OPTION");
	await rejectsWith(vm.shell(), "E_OPTION");
	await rejectsWith(vm.expose(3000), "E_OPTION");
	await rejectsWith(vm.snapshot(), "E_OPTION");
});

// ---------------------------------------------------------------------------
// spawn
// ---------------------------------------------------------------------------

test("syncMounts() drops guest file caches via sh and maps failures to E_UNSUPPORTED", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	await vm.syncMounts();
	const call = kernel.execCalls[0];
	assert.equal(call?.file, "sh");
	assert.deepEqual(call?.args?.slice(0, 1), ["-c"]);
	assert.match(String(call?.args?.[1]), /\/proc\/sys\/vm\/drop_caches/);
	assert.deepEqual(call?.options, { cwd: "/" });

	kernel.execHandler = () => ({
		stdout: "",
		stderr: "sh: can't create /proc/sys/vm/drop_caches: Permission denied\n",
		exitCode: 1,
		signal: null,
	});
	const error = await rejectsWith(vm.syncMounts(), "E_UNSUPPORTED", /Permission denied/);
	assert.match(error.hint ?? "", /drop_caches/);
	assert.match(error.hint ?? "", /sudo/);

	await vm.stop();
	await rejectsWith(vm.syncMounts(), "E_OPTION", /machine is stopped/);
});

test("spawn streams stdout, forwards stdin, kill and maps the exit status", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const fake = createFakeSubprocess();
	kernel.spawnHandler = () => fake;

	const proc = await vm.spawn("node", ["app.js"], { cwd: "/data", env: { A: "1" }, user: "root" });
	assert.equal(proc.pid, 4242);
	const call = kernel.spawnCalls[0];
	assert.equal(call?.file, "node");
	assert.deepEqual(call?.args, ["app.js"]);
	assert.deepEqual(call?.options, { pty: false, cwd: "/data", env: { A: "1" }, user: "root" });

	const stdoutReader = proc.stdout.getReader();
	const stderrReader = proc.stderr.getReader();
	fake.pushStdout("out1");
	fake.pushStderr("err1");
	const first = await stdoutReader.read();
	assert.equal(new TextDecoder().decode(first.value), "out1");
	const firstErr = await stderrReader.read();
	assert.equal(new TextDecoder().decode(firstErr.value), "err1");

	const writer = proc.stdin.getWriter();
	await writer.write("hello");
	assert.deepEqual(fake.stdinChunks, ["hello"]);

	proc.kill("SIGINT");
	assert.deepEqual(fake.kills, ["SIGINT"]);

	fake.finish("out2", "err2", 7);
	assert.deepEqual(await stdoutReader.read(), {
		value: new TextEncoder().encode("out2"),
		done: false,
	});
	assert.equal((await stdoutReader.read()).done, true);
	assert.deepEqual(await stderrReader.read(), {
		value: new TextEncoder().encode("err2"),
		done: false,
	});
	assert.equal((await stderrReader.read()).done, true);
	assert.deepEqual(await proc.exited, { exitCode: 7, signal: null });
});

test("spawn maps signal and closed endings and the string overload", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;

	const fake = createFakeSubprocess();
	kernel.spawnHandler = () => fake;
	const proc = await vm.spawn("npm", ["start"]);
	assert.equal(kernel.spawnCalls[0]?.file, "npm");
	fake.signalled(9);
	assert.deepEqual(await proc.exited, { exitCode: null, signal: 9 });

	const fake2 = createFakeSubprocess();
	kernel.spawnHandler = () => fake2;
	const proc2 = await vm.spawn("echo hello");
	assert.equal(kernel.spawnCalls[1]?.file, "sh");
	assert.deepEqual(kernel.spawnCalls[1]?.args, ["-lc", "echo hello"]);
	await proc2.close();
	assert.equal(fake2.closed, true);
	assert.deepEqual(await proc2.exited, { exitCode: null, signal: null });
});

test("spawn rejects with mapped errors and validates options", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	kernel.spawnHandler = () => {
		throw new PtyError("EREMOTE", "kwtty: exec missing: No such file or directory", undefined, {
			stage: "exec",
			guestCode: "ENOENT",
		});
	};
	await rejectsWith(vm.spawn("missing", []), "E_NOT_FOUND", /command not found: missing/);
	await rejectsWith(vm.spawn("ls", ["-l"], { timeout: 5 } as never), "E_OPTION", /unknown option/);
	await rejectsWith(vm.spawn(""), "E_OPTION");
});

// ---------------------------------------------------------------------------
// shell
// ---------------------------------------------------------------------------

test("shell opens a pty with sensible defaults and forwards io", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const pty = createFakePty();
	kernel.spawnHandler = () => pty;

	const term = await vm.shell();
	assert.equal(term.pid, 5151);
	const call = kernel.spawnCalls[0];
	assert.equal(call?.file, undefined);
	assert.equal(call?.args, undefined);
	assert.deepEqual(call?.options, { pty: true, cols: 80, rows: 24, cwd: "/work" });

	const reader = term.output.getReader();
	pty.push("prompt$ ");
	const chunk = await reader.read();
	assert.equal(new TextDecoder().decode(chunk.value), "prompt$ ");
	await term.write("echo hi\n");
	assert.deepEqual(pty.writes, ["echo hi\n"]);
	term.resize(120, 40);
	assert.deepEqual(pty.resizes, [[120, 40]]);
	term.kill("SIGTERM");
	assert.deepEqual(pty.kills, ["SIGTERM"]);
	pty.finish(0);
	assert.deepEqual(await term.exited, { exitCode: 0, signal: null });
});

test("shell validates options and maps spawn errors", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const pty = createFakePty();
	kernel.spawnHandler = () => pty;
	await vm.shell({
		cols: 100,
		rows: 30,
		cwd: "/data",
		env: { TERM: "x" },
		user: "root",
		term: "vt100",
	});
	assert.deepEqual(kernel.spawnCalls[0]?.options, {
		pty: true,
		cols: 100,
		rows: 30,
		cwd: "/data",
		env: { TERM: "x" },
		user: "root",
		term: "vt100",
	});
	await rejectsWith(vm.shell({ cols: 0 }), "E_OPTION", /cols/);
	await rejectsWith(vm.shell({ rows: 1.5 }), "E_OPTION", /rows/);
	await rejectsWith(vm.shell({ term: "" }), "E_OPTION", /term/);
	await rejectsWith(vm.shell({ term: "x".repeat(65) }), "E_OPTION", /term/);
	await rejectsWith(vm.shell({ term: "caf\u00e9" }), "E_OPTION", /term/);
	await rejectsWith(vm.shell({ cwd: "/work\0" }), "E_OPTION", /NUL/);
	await rejectsWith(vm.shell({ bogus: 1 } as never), "E_OPTION", /unknown option/);
	await rejectsWith(vm.shell("bad" as never), "E_OPTION");

	kernel.spawnHandler = () => {
		throw new PtyError("ETIMEDOUT", "no kwtty");
	};
	await rejectsWith(vm.shell(), "E_TIMEOUT", /did not respond/);

	// Engine argument errors (RangeError) surface as E_OPTION, not E_INTERNAL.
	const grumpy = createFakePty();
	grumpy.kill = () => {
		throw new RangeError("unknown signal: NOPE");
	};
	grumpy.resize = () => {
		throw new RangeError("bad size");
	};
	kernel.spawnHandler = () => grumpy;
	const term = await vm.shell();
	assert.throws(
		() => term.kill("NOPE"),
		(error: unknown) =>
			error instanceof MachineError &&
			error.code === "E_OPTION" &&
			/unknown signal/.test(error.message),
	);
	assert.throws(
		() => term.resize(0, 0),
		(error: unknown) => error instanceof MachineError && error.code === "E_OPTION",
	);
});

test("process.kill maps engine argument errors to E_OPTION", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const fake = createFakeSubprocess();
	fake.kill = () => {
		throw new RangeError("unknown signal: NOPE");
	};
	kernel.spawnHandler = () => fake;
	const proc = await vm.spawn("sleep", ["1"]);
	assert.throws(
		() => proc.kill("NOPE"),
		(error: unknown) =>
			error instanceof MachineError &&
			error.code === "E_OPTION" &&
			/unknown signal/.test(error.message),
	);
});

// ---------------------------------------------------------------------------
// fs
// ---------------------------------------------------------------------------

test("machine.fs reads and writes the mounted host filesystems", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot({ mounts: { "/data": { "a.txt": "A" } } });
	const mounts = runtime.kernels[0]?.options.mounts as Record<string, MemoryFs>;
	assert.equal(await vm.fs.readText("/data/a.txt"), "A");
	await vm.fs.write("/work/hello.txt", "hi");
	await vm.fs.write("/data/sub/b.txt", new Uint8Array([1, 2, 3]));
	assert.equal(mounts["/work"]?.readText("/hello.txt"), "hi");
	assert.deepEqual(mounts["/data"]?.readFile("/sub/b.txt"), new Uint8Array([1, 2, 3]));
	// Writes made by the guest show up immediately.
	mounts["/work"]?.writeFile("/from-guest.txt", "guest");
	assert.equal(await vm.fs.readText("/work/from-guest.txt"), "guest");
	const listing = await vm.fs.list("/work");
	assert.deepEqual(listing, [
		{ name: "from-guest.txt", type: "file" },
		{ name: "hello.txt", type: "file" },
	]);
	await rejectsWith(vm.fs.read("/etc/passwd"), "E_PATH");
	await rejectsWith(vm.fs.read("/work/missing"), "E_NOT_FOUND");
});

// ---------------------------------------------------------------------------
// expose
// ---------------------------------------------------------------------------

test("expose uses the runtime host endpoint when available and closes it on stop", async () => {
	const runtime = new FakeRuntime();
	let innerClosed = 0;
	let innerFetches = 0;
	runtime.endpointFactory = async (target) => ({
		port: target.port,
		url: `http://127.0.0.1:${43000 + target.port}`,
		async fetch(path = "/") {
			innerFetches++;
			return new Response(`endpoint:${target.port}:${path}`);
		},
		async close() {
			innerClosed++;
		},
	});
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot({ template: "alpine" });
	const kernel = runtime.kernels[0] as FakeKernel;
	const endpoint = await vm.expose(3000);
	assert.equal(endpoint.port, 3000);
	assert.equal(endpoint.url, "http://127.0.0.1:46000");
	assert.equal(runtime.endpointTargets.length, 1);
	assert.equal(runtime.endpointTargets[0]?.port, 3000);
	const socket = await runtime.endpointTargets[0]?.connect();
	assert.deepEqual(socket, { port: 3000 } as never);
	assert.deepEqual(kernel.connectCalls, [3000]);
	const response = await endpoint.fetch("/hello");
	assert.equal(await response.text(), "endpoint:3000:/hello");
	assert.equal(innerFetches, 1);

	const second = await vm.expose(8081);
	await endpoint.close();
	await endpoint.close();
	assert.equal(innerClosed, 1, "endpoint close is idempotent");
	await rejectsWith(endpoint.fetch("/"), "E_OPTION", /closed/);

	await vm.stop();
	assert.equal(innerClosed, 2, "stop closes remaining endpoints");
	await rejectsWith(second.fetch("/"), "E_OPTION", /closed/);
});

test("expose falls back to fetch over vsock on platforms without host endpoints", async () => {
	const { runtime, Machine } = machineWith({
		name: "web",
		supports: { hostEndpoints: false, storage: false },
		noDefaultNet: true,
		distro: undefined,
	});
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const endpoint = await vm.expose(3000);
	assert.equal(endpoint.url, undefined);
	assert.equal(endpoint.port, 3000);
	const response = await endpoint.fetch("/api?x=1", { method: "POST", body: "hi" });
	assert.equal(response.status, 200);
	assert.equal(kernel.fetchCalls[0]?.input, "http://guest:3000/api?x=1");
	assert.equal(kernel.fetchCalls[0]?.init?.method, "POST");
	await endpoint.fetch("no-slash");
	assert.equal(kernel.fetchCalls[1]?.input, "http://guest:3000/no-slash");

	kernel.fetchHandler = () => {
		throw new PtyError("ECONNREFUSED", "connection refused");
	};
	await rejectsWith(endpoint.fetch("/"), "E_NETWORK", /refused/);

	await endpoint.close();
	await rejectsWith(endpoint.fetch("/"), "E_OPTION", /closed/);
});

test("expose validates ports and wraps endpoint errors", async () => {
	const { Machine } = machineWith();
	const vm = await Machine.boot();
	for (const port of [0, 65536, -1, 1.5, "3000" as never]) {
		await rejectsWith(vm.expose(port), "E_OPTION", /port must be an integer/);
	}
	const failing = machineWith();
	const failingVm = await failing.Machine.boot();
	failing.runtime.endpointError = new MachineError("E_NETWORK", "cannot listen");
	await rejectsWith(failingVm.expose(3000), "E_NETWORK", /cannot listen/);
	failing.runtime.endpointError = new Error("listen EACCES");
	await rejectsWith(failingVm.expose(3000), "E_INTERNAL", /EACCES/);
});

// ---------------------------------------------------------------------------
// stop
// ---------------------------------------------------------------------------

test("stop() powers off gracefully, is idempotent and closes endpoints", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	await vm.expose(3000);
	await vm.stop();
	assert.equal(vm.state, "stopped");
	assert.ok(
		kernel.execCalls.some(
			(call) => call.file === "sh" && (call.args[1] ?? "").includes("poweroff"),
		),
		"graceful poweroff must be attempted",
	);
	assert.equal(kernel.stopCalls, 0, "no forced stop when poweroff succeeds");
	await vm.stop();
	await vm.stop();
	assert.equal(
		kernel.execCalls.filter((call) => (call.args[1] ?? "").includes("poweroff")).length,
		1,
	);
	await rejectsWith(vm.expose(3000), "E_OPTION");
});

test("stop() falls back to kernel.stop() after the grace period", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	kernel.execOnPoweroff = false;
	let stopped = false;
	kernel.stopHandler = () => {
		stopped = true;
	};
	const pending = vm.stop();
	await tick();
	assert.equal(vm.state, "stopped");
	assert.equal(stopped, false, "still waiting for graceful poweroff");
	t.mock.timers.tick(STOP_GRACE_MS);
	await pending;
	assert.equal(stopped, true);
	assert.equal(kernel.stopCalls, 1);
});

test("stop() shares one in-flight shutdown between concurrent callers", async () => {
	const { runtime, Machine } = machineWith();
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const [a, b] = await Promise.all([vm.stop(), vm.stop()]);
	assert.equal(a, undefined);
	assert.equal(b, undefined);
	assert.equal(
		kernel.execCalls.filter((call) => (call.args[1] ?? "").includes("poweroff")).length,
		1,
	);
});

test("expose() racing stop() yields a closed endpoint and never leaks it", async () => {
	const runtime = new FakeRuntime();
	let releaseEndpoint!: (endpoint: {
		port: number;
		url: string;
		fetch(path?: string): Promise<Response>;
		close(): Promise<void>;
	}) => void;
	let innerClosed = 0;
	runtime.endpointFactory = () =>
		new Promise((resolve) => {
			releaseEndpoint = resolve;
		});
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	const exposePromise = vm.expose(3000);
	const stopPromise = vm.stop();
	await tick();
	releaseEndpoint({
		port: 3000,
		url: "http://127.0.0.1:1",
		fetch: async () => new Response("x"),
		close: async () => {
			innerClosed++;
		},
	});
	const endpoint = await exposePromise;
	await stopPromise;
	assert.equal(innerClosed, 1, "stop closes the endpoint created by the racing expose");
	await rejectsWith(endpoint.fetch("/"), "E_OPTION", /closed/);
	assert.equal(vm.state, "stopped");
});

test("expose() rejects and closes the endpoint when the guest exits during creation", async () => {
	const runtime = new FakeRuntime();
	let releaseEndpoint!: (endpoint: {
		port: number;
		url: string;
		fetch(path?: string): Promise<Response>;
		close(): Promise<void>;
	}) => void;
	let innerClosed = 0;
	runtime.endpointFactory = () =>
		new Promise((resolve) => {
			releaseEndpoint = resolve;
		});
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	const kernel = runtime.kernels[0] as FakeKernel;
	const exposePromise = vm.expose(3000);
	await tick();
	kernel.exit("halt");
	await tick();
	releaseEndpoint({
		port: 3000,
		url: "http://127.0.0.1:1",
		fetch: async () => new Response("x"),
		close: async () => {
			innerClosed++;
		},
	});
	await rejectsWith(exposePromise, "E_OPTION", /machine is stopped/);
	assert.equal(innerClosed, 1);
});

test("concurrent reset() calls are serialized and never leak kernels", async () => {
	const runtime = new FakeRuntime();
	const { Machine } = createNocket(runtime);
	const vm = await Machine.boot();
	await Promise.all([vm.reset(), vm.reset()]);
	assert.equal(runtime.kernels.length, 3);
	const [k0, k1, k2] = runtime.kernels as [FakeKernel, FakeKernel, FakeKernel];
	assert.equal(k0.stopCalls, 1);
	assert.equal(k1.stopCalls, 1);
	assert.equal(k2.exitedSettled, false);
	assert.equal(k2.stopCalls, 0);
	assert.equal(vm.state, "running");
	assert.deepEqual(vm.info.state, "running");
	await vm.stop();
});
