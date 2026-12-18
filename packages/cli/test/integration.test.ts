/**
 * Network + real-template integration tests. They download the Alpine image
 * and install packages with apk, so they run via `bun run test:integration`
 * (which sets VMLY_TEST_NETWORK=1) and are skipped otherwise.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Machine, MachineError, type ProgressEvent } from "../src/index.ts";

const SRC_CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const network = process.env.VMLY_TEST_NETWORK === "1";

const cacheDir = await mkdtemp(join(tmpdir(), "vmly-integration-"));
process.env.VMLY_CACHE_DIR = cacheDir;

after(async () => {
	await rm(cacheDir, { recursive: true, force: true });
});

function opts(timeout: number) {
	return {
		timeout,
		skip: network
			? false
			: "network tests: run with `bun run test:integration` (sets VMLY_TEST_NETWORK=1)",
	};
}

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

test("python-node template (ephemeral): builds, caches and restores", opts(300_000), async () => {
	const events: ProgressEvent[] = [];
	const started = performance.now();
	const vm = await Machine.boot({
		template: "python-node",
		onProgress: (event) => events.push(event),
	});
	const firstMs = performance.now() - started;
	try {
		assert.equal(vm.info.template, "python-node");
		assert.equal(vm.info.memoryMiB, 512);
		assert.equal(vm.info.cpus, 1);
		assert.equal(vm.info.storage, "ephemeral");
		const stages = events.map((event) => event.stage);
		assert.ok(stages.includes("download"), `expected download events, got ${stages.join(",")}`);
		assert.ok(stages.includes("install"), `expected install, got ${stages.join(",")}`);
		assert.ok(stages.includes("snapshot"), `expected snapshot, got ${stages.join(",")}`);
		assert.equal(stages.at(-1), "ready");
		assert.deepEqual(
			events.filter((event) => event.stage === "install").map((event) => event.detail),
			["python3, nodejs, npm"],
		);

		const py = await vm.exec("python3 -c 'print(6*7)'");
		assert.equal(py.exitCode, 0);
		assert.equal(py.stdout, "42\n");
		const node = await vm.exec("node -e 'console.log(6*7)'");
		assert.equal(node.exitCode, 0);
		assert.equal(node.stdout, "42\n");
		const npm = await vm.exec("npm", ["--version"], { timeout: 30_000 });
		assert.equal(npm.exitCode, 0);
		assert.match(npm.stdout, /^\d+\.\d+\.\d+/m);
	} finally {
		await vm.stop();
	}

	const templateDir = join(cacheDir, "templates");
	const versions = await readdir(templateDir);
	assert.equal(versions.length, 1);
	const cachedFiles = await readdir(join(templateDir, versions[0] as string));
	assert.ok(
		cachedFiles.some((name) => name.startsWith("python-node-") && name.endsWith(".snapshot")),
		`expected a cached snapshot, got ${cachedFiles.join(", ")}`,
	);

	const secondEvents: ProgressEvent[] = [];
	const secondStarted = performance.now();
	const vm2 = await Machine.boot({
		template: "python-node",
		onProgress: (event) => secondEvents.push(event),
	});
	const secondMs = performance.now() - secondStarted;
	try {
		assert.equal(
			secondEvents.some((event) => event.stage === "install" || event.stage === "snapshot"),
			false,
			"cached boot must not reinstall or re-snapshot",
		);
		assert.ok(
			secondMs < firstMs,
			`cached boot (${secondMs} ms) should beat first build (${firstMs} ms)`,
		);
		assert.equal((await vm2.exec("python3 -c 'print(1+1)'")).stdout, "2\n");
		assert.equal((await vm2.exec("node -e 'console.log(1+1)'")).stdout, "2\n");
	} finally {
		await vm2.stop();
	}
});

test("ffmpeg template (ephemeral): builds once and runs ffmpeg", opts(300_000), async () => {
	const events: ProgressEvent[] = [];
	const vm = await Machine.boot({
		template: "ffmpeg",
		onProgress: (event) => events.push(event),
	});
	try {
		const stages = events.map((event) => event.stage);
		assert.ok(stages.includes("install"), `expected install, got ${stages.join(",")}`);
		assert.ok(stages.includes("snapshot"), `expected snapshot, got ${stages.join(",")}`);
		const version = await vm.exec("ffmpeg", ["-version"]);
		assert.equal(version.exitCode, 0);
		assert.match(version.stdout, /^ffmpeg version /);
		const run = await vm.exec(
			"ffmpeg -hide_banner -loglevel error -f lavfi -i sine=frequency=440:duration=0.1 -f null -",
		);
		assert.equal(run.exitCode, 0, `ffmpeg failed: ${run.stderr}`);
	} finally {
		await vm.stop();
	}

	const secondEvents: ProgressEvent[] = [];
	const vm2 = await Machine.boot({
		template: "ffmpeg",
		onProgress: (event) => secondEvents.push(event),
	});
	try {
		assert.equal(
			secondEvents.some((event) => event.stage === "install"),
			false,
			"cached ffmpeg template must not reinstall",
		);
		assert.equal((await vm2.exec("ffmpeg -version")).exitCode, 0);
	} finally {
		await vm2.stop();
	}
});

test(
	"python-node template (persist): installs into a data disk, keeps files and survives reset",
	opts(300_000),
	async () => {
		const events: ProgressEvent[] = [];
		const vm = await Machine.boot({
			template: "python-node",
			storage: { name: "work" },
			onProgress: (event) => events.push(event),
		});
		try {
			assert.equal(vm.info.storage, "work");
			assert.ok(events.some((event) => event.stage === "install"));
			assert.equal(
				events.some((event) => event.stage === "snapshot"),
				false,
				"persist boots do not snapshot",
			);
			assert.equal((await vm.exec("python3 --version")).exitCode, 0);
			const note = await vm.exec("sh", ["-c", "echo persistent > /home/user/keep.txt"]);
			assert.equal(note.exitCode, 0);
		} finally {
			await vm.stop();
		}
		assert.ok(existsSync(join(cacheDir, "storage", "work.img")));

		const secondEvents: ProgressEvent[] = [];
		const vm2 = await Machine.boot({
			template: "python-node",
			storage: { name: "work" },
			onProgress: (event) => secondEvents.push(event),
		});
		try {
			assert.equal(
				secondEvents.some((event) => event.stage === "install"),
				false,
				"second boot must not reinstall",
			);
			assert.equal((await vm2.exec("cat /home/user/keep.txt")).stdout, "persistent\n");
			assert.equal((await vm2.exec("python3 -c 'print(3*3)'")).stdout, "9\n");

			await vm2.reset();
			assert.equal(vm2.state, "running");
			assert.equal((await vm2.exec("cat /home/user/keep.txt")).stdout, "persistent\n");
			assert.equal((await vm2.exec("python3 -c 'print(4*4)'")).stdout, "16\n");
		} finally {
			await vm2.stop();
		}
	},
);

test("expose() serves a guest server over a real loopback URL", opts(240_000), async () => {
	const vm = await Machine.boot({ template: "alpine" });
	const body = "hello from vmly\n";
	const response = `HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: ${body.length}\\r\\nConnection: close\\r\\n\\r\\n${body}`;
	const serve = `while true; do printf '${response}' | nc -l -p 8080 -w 2 >/dev/null 2>&1; done`;
	try {
		const server = await vm.spawn("sh", ["-c", serve]);
		await server.stdout.cancel();
		await server.stderr.cancel();
		const endpoint = await vm.expose(8080);
		assert.match(endpoint.url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
		let got: Response | undefined;
		const deadline = Date.now() + 8000;
		for (;;) {
			try {
				got = await fetch(`${endpoint.url}/`);
				break;
			} catch (error) {
				if (Date.now() > deadline) {
					throw error;
				}
				await tick(150);
			}
		}
		assert.equal(got?.status, 200);
		assert.equal(await got?.text(), body);
		const throughEndpoint = await endpoint.fetch("/again");
		assert.equal(throughEndpoint.status, 200);
		assert.equal(await throughEndpoint.text(), body);

		await endpoint.close();
		await rejectsWith(endpoint.fetch("/"), "E_OPTION", /closed/);
		server.kill("SIGKILL");
		await server.close().catch(() => {});
	} finally {
		await vm.stop();
	}
});

test(
	"network policy allows listed hosts and refuses the rest over real TLS",
	opts(240_000),
	async () => {
		const vm = await Machine.boot({
			template: "alpine",
			policy: { allow: ["example.com"] },
		});
		try {
			assert.equal(vm.info.network, "on");
			const allowed = await vm.exec("wget -T 20 -qO- https://example.com");
			assert.equal(allowed.exitCode, 0, allowed.stderr);
			assert.match(allowed.stdout, /Example Domain/);
			const denied = await vm.exec("wget -T 5 -qO- https://example.org");
			assert.notEqual(denied.exitCode, 0);
			assert.equal(denied.stdout, "");
		} finally {
			await vm.stop();
		}
	},
);

test(
	"vmly run --template python-node uses the cached template end to end",
	opts(120_000),
	async () => {
		const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
			(resolve, reject) => {
				const child = spawn(
					process.execPath,
					[SRC_CLI, "run", "--template", "python-node", "python3 -c 'print(5*5)'"],
					{
						env: { ...process.env, VMLY_CACHE_DIR: cacheDir, NO_COLOR: "1" },
						stdio: ["pipe", "pipe", "pipe"],
					},
				);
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
				child.on("error", reject);
				child.on("close", (code) => resolve({ code, stdout, stderr }));
				child.stdin.end();
			},
		);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout, "25\n");
		assert.equal(result.stderr, "");
	},
);

test("vmly template build uses the shared cache and exits 0", opts(120_000), async () => {
	const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
		(resolve, reject) => {
			const child = spawn(process.execPath, [SRC_CLI, "template", "build", "python-node"], {
				env: { ...process.env, VMLY_CACHE_DIR: cacheDir, NO_COLOR: "1" },
				stdio: ["pipe", "pipe", "pipe"],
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
			child.on("error", reject);
			child.on("close", (code) => resolve({ code, stdout, stderr }));
			child.stdin.end();
		},
	);
	assert.equal(result.code, 0, result.stderr);
	assert.equal(result.stdout, "template python-node ready\n");
	assert.equal(result.stderr, "");
});
