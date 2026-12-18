import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import packageJson from "../package.json" with { type: "json" };
import { createNode, Machine, MachineError, MemoryFs, nodeFs } from "../src/index.ts";

// Isolate nocket's cache (persistent storage, distro images) from the user's home.
const cacheDir = await mkdtemp(join(tmpdir(), "nocket-vm-test-"));
process.env.NOCKET_CACHE_DIR = cacheDir;
after(async () => {
	await rm(cacheDir, { recursive: true, force: true });
});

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

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		text += decoder.decode(value, { stream: true });
	}
	text += decoder.decode();
	return text;
}

function collector(stream: ReadableStream<Uint8Array>) {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let ended = false;
	void (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				text += decoder.decode(value, { stream: true });
			}
		} catch {
			// Stream cancelled on purpose.
		}
		ended = true;
	})();
	return {
		get text() {
			return text;
		},
		get ended() {
			return ended;
		},
		async waitFor(predicate: (current: string) => boolean, timeoutMs: number): Promise<string> {
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				if (predicate(text)) {
					return text;
				}
				if (ended || Date.now() > deadline) {
					throw new Error(`timed out waiting for output; got: ${JSON.stringify(text.slice(-300))}`);
				}
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		},
	};
}

test("base machine: boot, exec forms, stdin, non-zero exits and error mapping", {
	timeout: 30_000,
}, async () => {
	const vm = await Machine.boot();
	try {
		assert.deepEqual(
			{ ...vm.info },
			{
				name: "nocket",
				version: packageJson.version,
				engine: "0.3.0-261211-8c60aa6",
				template: "@nocket/base",
				memoryMiB: 512,
				cpus: 1,
				storage: "ephemeral",
				network: "on",
				state: "running",
				transport: "inline",
				mounts: ["/work"],
				supports: { storage: true, hostEndpoints: true },
			},
		);

		const uname = await vm.exec("uname -a");
		assert.equal(uname.exitCode, 0);
		assert.match(uname.stdout, /^Linux .* aarch64 Linux/m);
		assert.equal(uname.stderr, "");

		const args = await vm.exec("sh", ["-c", "echo out; echo err >&2; exit 3"]);
		assert.deepEqual(args, { stdout: "out\n", stderr: "err\n", exitCode: 3, signal: null });

		const stdin = await vm.exec("cat", [], { input: "hello" });
		assert.equal(stdin.stdout, "hello");
		assert.equal(stdin.exitCode, 0);

		const pwd = await vm.exec("pwd");
		assert.equal(pwd.stdout, "/work\n");

		// String form runs through the shell: a missing command is a normal 127 exit.
		const throughShell = await vm.exec("definitely-not-a-command");
		assert.equal(throughShell.exitCode, 127);
		assert.match(throughShell.stderr, /not found/);
		// Args form starts the program directly: a missing binary is E_NOT_FOUND.
		await rejectsWith(vm.exec("definitely-not-a-command", []), "E_NOT_FOUND", /command not found/);
		await rejectsWith(
			vm.exec("sh", ["-c", "pwd"], { cwd: "/missing-dir" }),
			"E_NOT_FOUND",
			/working directory/,
		);

		const started = Date.now();
		await rejectsWith(vm.exec("sleep 20", { timeout: 150 }), "E_TIMEOUT", /timed out/);
		assert.ok(Date.now() - started < 5000);
		// The machine is still healthy after a timed-out command.
		assert.equal((await vm.exec("echo alive")).stdout, "alive\n");

		const controller = new AbortController();
		const pending = vm.exec("sleep 20", { signal: controller.signal });
		setTimeout(() => controller.abort(), 100);
		await rejectsWith(pending, "E_ABORTED");
		assert.equal((await vm.exec("echo alive-again")).stdout, "alive-again\n");
	} finally {
		await vm.stop();
	}
	assert.equal(vm.state, "stopped");
	await rejectsWith(vm.exec("echo nope"), "E_OPTION", /machine is stopped/);
});

test("base machine: fs over /work and custom mounts, both directions", {
	timeout: 30_000,
}, async () => {
	const vm = await Machine.boot({ mounts: { "/data": { "host.txt": "from-host\n" } } });
	try {
		assert.ok(vm.info.state === "running");
		assert.equal((await vm.exec("cat /data/host.txt")).stdout, "from-host\n");
		assert.equal(await vm.fs.readText("/data/host.txt"), "from-host\n");

		await vm.fs.write("/work/note.txt", "host-notes\n");
		await vm.fs.write("/work/nested/deep/file.txt", "deep");
		assert.deepEqual(await vm.fs.list("/work"), [
			{ name: "nested", type: "dir" },
			{ name: "note.txt", type: "file" },
		]);
		assert.equal(await vm.fs.readText("/work/nested/deep/file.txt"), "deep");
		// Host writes reach the guest after the 9p attribute cache window (~1 s).
		await new Promise((resolve) => setTimeout(resolve, 1300));
		assert.equal((await vm.exec("cat /work/note.txt")).stdout, "host-notes\n");

		// Guest writes reach the host immediately.
		await vm.exec("sh", ["-c", "echo from-guest > /work/guest.txt"]);
		assert.equal(await vm.fs.readText("/work/guest.txt"), "from-guest\n");
		const big = new Uint8Array(128 * 1024);
		for (let i = 0; i < big.length; i++) {
			big[i] = i % 256;
		}
		await vm.fs.write("/data/blob.bin", big);
		await new Promise((resolve) => setTimeout(resolve, 1300));
		const roundtrip = await vm.exec("sha256sum", ["/data/blob.bin"]);
		assert.equal(roundtrip.exitCode, 0);
		assert.match(roundtrip.stdout, /^[0-9a-f]{64}/);
	} finally {
		await vm.stop();
	}
});

test("base machine: exec maxOutputBytes kills noisy programs on stdout and stderr", {
	timeout: 30_000,
}, async () => {
	const vm = await Machine.boot();
	try {
		const small = await vm.exec("echo", ["hello"], { maxOutputBytes: 1024 });
		assert.equal(small.exitCode, 0);
		assert.equal(small.stdout, "hello\n");
		for (const command of ["yes", "yes >&2"]) {
			const error = await rejectsWith(
				vm.exec("sh", ["-c", command], { maxOutputBytes: 1024 }),
				"E_IO",
				/exceeded the limit/,
			);
			assert.match(error.hint ?? "", /1024 bytes/);
			assert.match(error.hint ?? "", /spawn\(\)/);
			// The machine survives a killed command.
			const after = await vm.exec("echo", ["still-alive"]);
			assert.equal(after.stdout, "still-alive\n");
		}
	} finally {
		await vm.stop();
	}
});

test("base machine: syncMounts makes host writes visible to new guest file opens", {
	timeout: 30_000,
}, async () => {
	const host = await mkdtemp(join(tmpdir(), "nocket-sync-host-"));
	try {
		await writeFile(join(host, "note.txt"), "first\n");
		const vm = await Machine.boot({ mounts: { "/work": nodeFs(host) } });
		try {
			assert.equal((await vm.exec("cat /work/note.txt")).stdout, "first\n");
			await writeFile(join(host, "note.txt"), "second\n");
			await writeFile(join(host, "new.txt"), "fresh\n");
			await vm.syncMounts();
			assert.equal((await vm.exec("cat /work/note.txt")).stdout, "second\n");
			assert.equal((await vm.exec("cat /work/new.txt")).stdout, "fresh\n");
			await rm(join(host, "new.txt"));
			await vm.syncMounts();
			assert.notEqual((await vm.exec("cat /work/new.txt")).exitCode, 0);
		} finally {
			await vm.stop();
		}
	} finally {
		await rm(host, { recursive: true, force: true });
	}
});

test("createNode({ cacheDir }) creates an isolated runtime cache per instance", {
	timeout: 30_000,
}, async () => {
	const customCache = await mkdtemp(join(tmpdir(), "nocket-node-cache-"));
	try {
		const { Machine: AgentMachine } = createNode({ cacheDir: customCache });
		const vm = await AgentMachine.boot({ storage: { name: "agent-1" } });
		try {
			assert.equal(vm.info.storage, "agent-1");
			assert.equal(vm.info.supports.storage, true);
			const meta = JSON.parse(
				await readFile(join(customCache, "storage", "agent-1.json"), "utf8"),
			) as { name: string };
			assert.equal(meta.name, "agent-1");
			const info = await stat(join(customCache, "storage", "agent-1.img"));
			assert.equal(info.isFile(), true);
		} finally {
			await vm.stop();
		}
	} finally {
		await rm(customCache, { recursive: true, force: true });
	}
});

test("base machine: spawn streams pipes, forwards signals and reports exit status", {
	timeout: 30_000,
}, async () => {
	const vm = await Machine.boot();
	try {
		const proc = await vm.spawn("sh", ["-c", "echo one; echo two >&2; exit 4"]);
		const [stdout, stderr, exited] = await Promise.all([
			readAll(proc.stdout),
			readAll(proc.stderr),
			proc.exited,
		]);
		assert.equal(stdout, "one\n");
		assert.equal(stderr, "two\n");
		assert.deepEqual(exited, { exitCode: 4, signal: null });

		const running = await vm.spawn("sleep", ["30"]);
		await running.stdout.cancel();
		await running.stderr.cancel();
		running.kill("SIGKILL");
		const killed = await running.exited;
		assert.equal(killed.exitCode, null);
		assert.equal(killed.signal, 9);

		const cat = await vm.spawn("cat");
		const writer = cat.stdin.getWriter();
		await writer.write("ping\n");
		await writer.close();
		assert.equal(await readAll(cat.stdout), "ping\n");
		await cat.stderr.cancel();
		assert.deepEqual(await cat.exited, { exitCode: 0, signal: null });

		await rejectsWith(vm.spawn("definitely-not-a-command", []), "E_NOT_FOUND", /command not found/);
	} finally {
		await vm.stop();
	}
});

test("base machine: shell() drives an interactive pty", { timeout: 30_000 }, async () => {
	const vm = await Machine.boot();
	try {
		const term = await vm.shell({ cols: 100, rows: 32, term: "xterm-256color" });
		const output = collector(term.output);
		const first = await output.waitFor((text) => text.includes("#"), 8000);
		assert.match(first, /base/);
		await term.write("echo hello-from-pty\n");
		await output.waitFor((text) => text.includes("hello-from-pty\r\n"), 8000);
		term.resize(120, 40);
		await term.write("exit\n");
		const status = await term.exited;
		assert.equal(status.exitCode, 0);
		assert.equal((await vm.exec("echo still-running")).stdout, "still-running\n");
	} finally {
		await vm.stop();
	}
});

test("base machine: snapshot and restore keep guest memory, mounts and host files", {
	timeout: 30_000,
}, async () => {
	const mem = new MemoryFs();
	const vm = await Machine.boot({ memoryMiB: 512, mounts: { "/work": mem } });
	try {
		await mem.writeFile("/host.txt", "host-content\n");
		await vm.exec("sh", ["-c", "echo remember-me > /tmp/state.txt"]);
		await vm.exec("sh", ["-c", "echo guest-file > /work/guest.txt"]);
		const marker = await vm.exec("sh", ["-c", "echo $PPID"]);
		assert.equal(marker.exitCode, 0);

		const snap = await vm.snapshot();
		assert.equal(vm.state, "stopped");
		assert.ok(snap.bytes.byteLength > 0);
		assert.equal(snap.memoryMiB, 512);
		assert.match(snap.fingerprint, /\S/);
		await rejectsWith(vm.exec("echo nope"), "E_OPTION", /machine is stopped/);

		await vm.restore(snap);
		assert.equal(vm.state, "running");
		assert.equal((await vm.exec("cat /tmp/state.txt")).stdout, "remember-me\n");
		assert.equal(await vm.fs.readText("/work/host.txt"), "host-content\n");
		assert.equal(await vm.fs.readText("/work/guest.txt"), "guest-file\n");
		assert.equal((await vm.exec("cat /work/host.txt")).stdout, "host-content\n");

		// Restore from raw bytes too.
		const again = await vm.snapshot();
		await vm.restore(again.bytes);
		assert.equal((await vm.exec("cat /tmp/state.txt")).stdout, "remember-me\n");
	} finally {
		await vm.stop();
	}
});

test("base machine: reset() starts fresh guest state but keeps host mounts", {
	timeout: 30_000,
}, async () => {
	const vm = await Machine.boot();
	try {
		await vm.fs.write("/work/host.txt", "keep-me\n");
		await vm.exec("sh", ["-c", "echo ephemeral > /tmp/eph.txt"]);
		assert.equal((await vm.exec("cat /tmp/eph.txt")).stdout, "ephemeral\n");
		await vm.reset();
		assert.equal(vm.state, "running");
		assert.equal((await vm.exec("cat /tmp/eph.txt 2>/dev/null || echo gone")).stdout, "gone\n");
		assert.equal(await vm.fs.readText("/work/host.txt"), "keep-me\n");
		assert.equal((await vm.exec("uname -s")).stdout, "Linux\n");
	} finally {
		await vm.stop();
	}
});

test("base machine: expose() opens a loopback URL and maps failed requests", {
	timeout: 30_000,
}, async () => {
	const vm = await Machine.boot();
	try {
		const endpoint = await vm.expose(9);
		assert.match(endpoint.url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
		// Nothing listens on port 9 in the guest: the request fails as a typed network error.
		await rejectsWith(endpoint.fetch("/"), "E_NETWORK", /guest port 9/);
		await endpoint.close();
		await rejectsWith(endpoint.fetch("/"), "E_OPTION", /closed/);
	} finally {
		await vm.stop();
	}
});

test("base machine: stop() is quick, graceful and idempotent", { timeout: 30_000 }, async () => {
	const vm = await Machine.boot();
	const started = Date.now();
	await vm.stop();
	const elapsed = Date.now() - started;
	assert.equal(vm.state, "stopped");
	assert.ok(elapsed < 3000, `stop took ${elapsed} ms`);
	await vm.stop();
	assert.equal(vm.state, "stopped");
});

test("template validation errors happen before any boot", { timeout: 15_000 }, async () => {
	await rejectsWith(
		Machine.boot({ template: "nope" as never }),
		"E_TEMPLATE",
		/@nocket\/base, @nocket\/alpine/,
	);
	const legacy = await rejectsWith(
		Machine.boot({ template: "python-node" as never }),
		"E_TEMPLATE",
		/\/etc\/kw-apk-enable.*sudo apk add python3 nodejs npm/,
	);
	assert.match(legacy.message, /not built in/);
	await rejectsWith(Machine.boot({ memoryMiB: 1 }), "E_OPTION", /memoryMiB/);
});

test("base machine: named storage persists files and resumes without a template", {
	timeout: 30_000,
}, async () => {
	const first = await Machine.boot({
		template: "@nocket/base",
		storage: { name: "vmtest" },
	});
	try {
		assert.equal(first.info.storage, "vmtest");
		assert.equal(first.info.template, "@nocket/base");
		assert.equal((await first.exec("echo keep > /data/note.txt")).exitCode, 0);
	} finally {
		await first.stop();
	}

	const resumed = await Machine.boot({ storage: { name: "vmtest" } });
	try {
		assert.equal(resumed.info.template, "@nocket/base");
		assert.equal(resumed.info.storage, "vmtest");
		assert.equal((await resumed.exec("cat /data/note.txt")).stdout, "keep\n");
	} finally {
		await resumed.stop();
	}

	// A different base cannot reuse the storage (rejected before any download).
	const mismatch = await rejectsWith(
		Machine.boot({ template: "@nocket/alpine", storage: { name: "vmtest" } }),
		"E_STORAGE",
		/belongs to @nocket\/base, not @nocket\/alpine/,
	);
	assert.match(mismatch.hint ?? "", /Boot with @nocket\/base, or use another storage name/);
});

test("base machine: an in-use storage rejects a second machine in the same process", {
	timeout: 30_000,
}, async () => {
	const first = await Machine.boot({ storage: { name: "locked" } });
	try {
		const error = await rejectsWith(
			Machine.boot({ storage: { name: "locked" } }),
			"E_STORAGE",
			/in use by process \d+/,
		);
		assert.match(error.hint ?? "", /another storage name/);
	} finally {
		await first.stop();
	}
	const again = await Machine.boot({ storage: { name: "locked" } });
	try {
		assert.equal(again.info.storage, "locked");
	} finally {
		await again.stop();
	}
});
