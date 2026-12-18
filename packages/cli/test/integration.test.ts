/**
 * Network integration tests: they download the Alpine distro image from the
 * engine release and install packages with apk. Run them with
 * `bun run test:integration` (sets NOCKET_TEST_NETWORK=1); they are skipped
 * otherwise.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Machine, MachineError, nodeFs, type ProgressEvent } from "@nocket/node";

const SRC_CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const network = process.env.NOCKET_TEST_NETWORK === "1";

const cacheDir = await mkdtemp(join(tmpdir(), "nocket-integration-"));
process.env.NOCKET_CACHE_DIR = cacheDir;

after(async () => {
	await rm(cacheDir, { recursive: true, force: true });
});

function opts(timeout: number) {
	return {
		timeout,
		skip: network
			? false
			: "network tests: run with `bun run test:integration` (sets NOCKET_TEST_NETWORK=1)",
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

function runCliProcess(
	args: string[],
	env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [SRC_CLI, ...args], {
			env: { ...process.env, NO_COLOR: "1", ...env },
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
	});
}

test(
	"alpine template: downloads the image and the documented apk workflow installs packages",
	opts(300_000),
	async () => {
		const events: ProgressEvent[] = [];
		const vm = await Machine.boot({
			template: "@nocket/alpine",
			onProgress: (event) => events.push(event),
		});
		try {
			assert.equal(vm.info.template, "@nocket/alpine");
			assert.equal(vm.info.storage, "ephemeral");
			assert.equal(vm.info.network, "on");
			const downloads = events
				.filter((event) => event.stage === "download")
				.map((event) => event.detail);
			assert.ok(
				downloads.includes("downloaded"),
				`expected a fresh download, got ${downloads.join(",")}`,
			);

			const os = await vm.exec("cat /etc/os-release");
			assert.equal(os.exitCode, 0);
			assert.match(os.stdout, /ID=alpine/);
			assert.match(os.stdout, /Alpine Linux/);

			// The documented workflow: enable Alpine's community repository, then install
			// the packages yourself (the hints in E_TEMPLATE errors name these commands).
			const install = await vm.exec(
				"sh",
				[
					"-lc",
					"/etc/kw-apk-enable && sudo -n apk add --no-cache python3 nodejs npm ffmpeg >/dev/null 2>&1",
				],
				{ timeout: 240_000 },
			);
			assert.equal(install.exitCode, 0, install.stderr);
			const python = await vm.exec("python3", ["-c", "print('hello from python')"]);
			assert.equal(python.exitCode, 0, python.stderr);
			assert.equal(python.stdout, "hello from python\n");
			const node = await vm.exec("node", ["-e", "console.log(6 * 7)"]);
			assert.equal(node.exitCode, 0, node.stderr);
			assert.equal(node.stdout, "42\n");
			const npm = await vm.exec("npm", ["--version"]);
			assert.equal(npm.exitCode, 0, npm.stderr);
			assert.match(npm.stdout, /^\d+\.\d+\.\d+\r?\n$/);
			const ffmpeg = await vm.exec("ffmpeg", ["-version"]);
			assert.equal(ffmpeg.exitCode, 0, ffmpeg.stderr);
			assert.match(ffmpeg.stdout, /^ffmpeg version /);
		} finally {
			await vm.stop();
		}

		// The image is cached under the provided cache directory.
		const versions = await readdir(join(cacheDir, "distros"));
		assert.ok(versions.length >= 1);
		const images = await readdir(join(cacheDir, "distros", versions[0] as string));
		assert.ok(images.includes("alpine.erofs"), `expected alpine.erofs in ${images.join(", ")}`);
	},
);

test("alpine template: a second boot uses the cached image", opts(120_000), async () => {
	const events: ProgressEvent[] = [];
	const started = performance.now();
	const vm = await Machine.boot({
		template: "alpine",
		onProgress: (event) => events.push(event),
	});
	const elapsed = performance.now() - started;
	try {
		assert.equal(vm.info.template, "@nocket/alpine");
		assert.deepEqual(
			events.filter((event) => event.stage === "download").map((event) => event.detail),
			["cached"],
		);
		assert.ok(elapsed < 15_000, `cached boot took ${Math.round(elapsed)} ms`);
		assert.equal((await vm.exec("uname", ["-s"])).stdout, "Linux\n");
	} finally {
		await vm.stop();
	}
});

test(
	"alpine template: persistent storage keeps files and resumes without a template",
	opts(300_000),
	async () => {
		const first = await Machine.boot({
			template: "alpine",
			storage: { name: "work" },
		});
		try {
			assert.equal(first.info.storage, "work");
			assert.equal(first.info.template, "@nocket/alpine");
			assert.equal((await first.exec("sh", ["-c", "echo note > /home/user/keep.txt"])).exitCode, 0);
			// /data is owned by root; the default user writes there through sudo/root.
			const dataWrite = await first.exec("sh", ["-c", "echo data > /data/keep.txt"], {
				user: "root",
			});
			assert.equal(dataWrite.exitCode, 0, dataWrite.stderr);
		} finally {
			await first.stop();
		}
		assert.ok(existsSync(join(cacheDir, "storage", "work.img")));
		assert.ok(existsSync(join(cacheDir, "storage", "work.json")));
		assert.equal(existsSync(join(cacheDir, "storage", "work.lock")), false);

		const resumed = await Machine.boot({ storage: { name: "work" } });
		try {
			assert.equal(resumed.info.template, "@nocket/alpine");
			assert.equal(resumed.info.storage, "work");
			assert.equal((await resumed.exec("cat /home/user/keep.txt")).stdout, "note\n");
			assert.equal((await resumed.exec("cat /data/keep.txt")).stdout, "data\n");
			await resumed.reset();
			assert.equal(resumed.state, "running");
			assert.equal(resumed.info.template, "@nocket/alpine");
			assert.equal((await resumed.exec("cat /home/user/keep.txt")).stdout, "note\n");
			assert.equal((await resumed.exec("cat /data/keep.txt")).stdout, "data\n");
		} finally {
			await resumed.stop();
		}

		// A base-shell machine cannot reuse an alpine storage (fails before any I/O).
		const mismatch = await rejectsWith(
			Machine.boot({ template: "@nocket/base", storage: { name: "work" } }),
			"E_STORAGE",
			/belongs to @nocket\/alpine, not @nocket\/base/,
		);
		assert.match(mismatch.hint ?? "", /Boot with @nocket\/alpine/);
	},
);

test(
	"alpine template: syncMounts refreshes host-mounted files for the default user",
	opts(120_000),
	async () => {
		const host = await mkdtemp(join(tmpdir(), "nocket-alpine-sync-"));
		try {
			await writeFile(join(host, "note.txt"), "first\n");
			const vm = await Machine.boot({
				template: "@nocket/alpine",
				mounts: { "/work": nodeFs(host) },
			});
			try {
				const first = await vm.exec("cat /work/note.txt");
				assert.equal(first.exitCode, 0, first.stderr);
				assert.equal(first.stdout, "first\n");
				await writeFile(join(host, "note.txt"), "second\n");
				await vm.syncMounts();
				const second = await vm.exec("cat /work/note.txt");
				assert.equal(second.exitCode, 0, second.stderr);
				assert.equal(second.stdout, "second\n");
			} finally {
				await vm.stop();
			}
		} finally {
			await rm(host, { recursive: true, force: true });
		}
	},
);

test(
	"custom distro image: named storage resumes with the same image and rejects template-less resume",
	opts(120_000),
	async () => {
		const versions = await readdir(join(cacheDir, "distros"));
		const image = join(cacheDir, "distros", versions[0] as string, "alpine.erofs");
		assert.ok(existsSync(image), "expected the cached alpine image from the previous tests");

		const first = await Machine.boot({
			template: { path: image },
			storage: { name: "custom-img" },
		});
		try {
			assert.equal(first.info.template, "custom");
			assert.equal(first.info.storage, "custom-img");
			const write = await first.exec("sh", ["-c", "echo custom > /data/custom.txt"], {
				user: "root",
			});
			assert.equal(write.exitCode, 0, write.stderr);
		} finally {
			await first.stop();
		}

		// Without a template the storage cannot know which image to boot.
		const noTemplate = await rejectsWith(
			Machine.boot({ storage: { name: "custom-img" } }),
			"E_STORAGE",
			/was created from a custom distro image/,
		);
		assert.match(noTemplate.hint ?? "", /same template/);

		const resumed = await Machine.boot({
			template: { path: image },
			storage: { name: "custom-img" },
		});
		try {
			assert.equal(resumed.info.template, "custom");
			assert.equal((await resumed.exec("cat /data/custom.txt")).stdout, "custom\n");
		} finally {
			await resumed.stop();
		}

		const mismatch = await rejectsWith(
			Machine.boot({ template: "@nocket/base", storage: { name: "custom-img" } }),
			"E_STORAGE",
			/belongs to custom, not @nocket\/base/,
		);
		assert.match(mismatch.hint ?? "", /same custom template/);
	},
);

test("expose() serves a guest server over a real loopback URL", opts(240_000), async () => {
	const vm = await Machine.boot({ template: "@nocket/alpine" });
	const body = "hello from nocket\n";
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
	"nocket template install/list/remove manage the alpine image in a fresh cache",
	opts(300_000),
	async () => {
		const freshCache = await mkdtemp(join(tmpdir(), "nocket-template-cli-"));
		try {
			const env = { NOCKET_CACHE_DIR: freshCache };
			const initialList = await runCliProcess(["template", "list"], env);
			assert.equal(initialList.code, 0, initialList.stderr);
			assert.match(initialList.stdout, /@nocket\/alpine {2}not installed {2}Alpine Linux/);

			const install = await runCliProcess(["template", "install", "@nocket/alpine"], env);
			assert.equal(install.code, 0, install.stderr);
			assert.equal(install.stdout, "installed @nocket/alpine\n");
			const versions = await readdir(join(freshCache, "distros"));
			assert.ok(versions.length >= 1);
			assert.ok(existsSync(join(freshCache, "distros", versions[0] as string, "alpine.erofs")));

			const installedList = await runCliProcess(["template", "list"], env);
			assert.equal(installedList.code, 0, installedList.stderr);
			assert.match(installedList.stdout, /@nocket\/alpine {2}installed {2}Alpine Linux/);

			const run = await runCliProcess(
				["run", "--template", "alpine", "head -1 /etc/os-release"],
				env,
			);
			assert.equal(run.code, 0, run.stderr);
			assert.match(run.stdout, /^NAME="Alpine Linux"/);
			assert.equal(run.stderr, "");

			const removed = await runCliProcess(["template", "remove", "@nocket/alpine"], env);
			assert.equal(removed.code, 0, removed.stderr);
			assert.equal(removed.stdout, "removed @nocket/alpine\n");
			assert.equal(
				existsSync(join(freshCache, "distros", versions[0] as string, "alpine.erofs")),
				false,
			);
			const removedAgain = await runCliProcess(["template", "remove", "@nocket/alpine"], env);
			assert.equal(removedAgain.code, 0);
			assert.equal(removedAgain.stdout, "@nocket/alpine is not installed\n");
		} finally {
			await rm(freshCache, { recursive: true, force: true });
		}
	},
);

test(
	"nocket run --template alpine uses the shared cache and resumes its storage without --template",
	opts(120_000),
	async () => {
		const result = await runCliProcess(["run", "--template", "@nocket/alpine", "echo via-cli"], {
			NOCKET_CACHE_DIR: cacheDir,
		});
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout, "via-cli\n");
		assert.equal(result.stderr, "");

		const stored = await runCliProcess(
			[
				"run",
				"--template",
				"@nocket/alpine",
				"--storage",
				"cli-alpine",
				"echo stored > /home/user/cli.txt",
			],
			{ NOCKET_CACHE_DIR: cacheDir },
		);
		assert.equal(stored.code, 0, stored.stderr);

		const resumed = await runCliProcess(
			["run", "--storage", "cli-alpine", "cat /home/user/cli.txt"],
			{ NOCKET_CACHE_DIR: cacheDir },
		);
		assert.equal(resumed.code, 0, resumed.stderr);
		assert.equal(resumed.stdout, "stored\n");

		const mismatch = await runCliProcess(
			["run", "--template", "@nocket/base", "--storage", "cli-alpine", "true"],
			{ NOCKET_CACHE_DIR: cacheDir },
		);
		assert.equal(mismatch.code, 1);
		assert.match(mismatch.stderr, /belongs to @nocket\/alpine, not @nocket\/base/);
	},
);
