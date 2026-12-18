import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };

const SRC_CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DIST_CLI = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));

interface CliResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

function runCli(
	args: string[],
	options: { cwd?: string; env?: Record<string, string>; entry?: string } = {},
): Promise<CliResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [options.entry ?? SRC_CLI, ...args], {
			cwd: options.cwd,
			env: { ...process.env, NO_COLOR: "1", ...options.env },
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

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "nocket-cli-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("nocket --help prints usage with examples and exits 0", async () => {
	const result = await runCli(["--help"]);
	assert.equal(result.code, 0);
	assert.match(result.stdout, /nocket — a portable Linux machine in WebAssembly/);
	assert.match(result.stdout, /nocket run \[options\]/);
	assert.match(result.stdout, /nocket template install <name>/);
	assert.match(result.stdout, /@nocket\/base/);
	assert.match(result.stdout, /@nocket\/alpine/);
	assert.match(result.stdout, /Examples:/);
	assert.equal(result.stderr, "");
});

test("nocket --version prints the package version", async () => {
	const result = await runCli(["--version"]);
	assert.equal(result.code, 0);
	assert.equal(result.stdout, `${packageJson.version}\n`);
	assert.equal(result.stderr, "");
});

test("nocket template list shows official templates and install status", async () => {
	await withTempDir(async (cache) => {
		const env = { NOCKET_CACHE_DIR: cache };
		const fresh = await runCli(["template", "list"], { env });
		assert.equal(fresh.code, 0);
		assert.equal(fresh.stderr, "");
		assert.equal(
			fresh.stdout,
			"@nocket/base    built-in       Base shell: busybox and the unkernel guest tools, no distro image\n" +
				"@nocket/alpine  not installed  Alpine Linux 3.24 with apk; /etc/kw-apk-enable adds the community repo\n",
		);
		await mkdir(join(cache, "distros", "v-test"), { recursive: true });
		await writeFile(join(cache, "distros", "v-test", "alpine.erofs"), "image");
		const installed = await runCli(["template", "list"], { env });
		assert.equal(installed.code, 0);
		assert.equal(
			installed.stdout,
			"@nocket/base    built-in   Base shell: busybox and the unkernel guest tools, no distro image\n" +
				"@nocket/alpine  installed  Alpine Linux 3.24 with apk; /etc/kw-apk-enable adds the community repo\n",
		);
	});
});

test("nocket template install and remove handle base and cached alpine artifacts", async () => {
	await withTempDir(async (cache) => {
		const env = { NOCKET_CACHE_DIR: cache };
		const installBase = await runCli(["template", "install", "@nocket/base"], { env });
		assert.equal(installBase.code, 0);
		assert.equal(installBase.stdout, "@nocket/base is built in — nothing to install\n");
		assert.equal(installBase.stderr, "");
		const installAlias = await runCli(["template", "install", "base"], { env });
		assert.equal(installAlias.stdout, "@nocket/base is built in — nothing to install\n");

		const removeBase = await runCli(["template", "remove", "base"], { env });
		assert.equal(removeBase.code, 1);
		assert.match(
			removeBase.stderr,
			/error: template @nocket\/base is built in and cannot be removed/,
		);
		assert.match(removeBase.stderr, /hint: Only downloaded distro images can be removed/);

		const removeMissing = await runCli(["template", "remove", "@nocket/alpine"], { env });
		assert.equal(removeMissing.code, 0);
		assert.equal(removeMissing.stdout, "@nocket/alpine is not installed\n");

		await mkdir(join(cache, "distros", "v-test"), { recursive: true });
		await writeFile(join(cache, "distros", "v-test", "alpine.erofs"), "image");
		await writeFile(join(cache, "distros", "v-test", "alpine.erofs.verified"), "{}");
		const removed = await runCli(["template", "remove", "@nocket/alpine"], { env });
		assert.equal(removed.code, 0);
		assert.equal(removed.stdout, "removed @nocket/alpine\n");
		assert.equal(existsSync(join(cache, "distros", "v-test", "alpine.erofs")), false);
		const listed = await runCli(["template", "list"], { env });
		assert.match(listed.stdout, /@nocket\/alpine {2}not installed {2}Alpine Linux/);
	});
});

test("nocket explains that a custom-image storage is SDK-only", async () => {
	await withTempDir(async (cache) => {
		const dir = join(cache, "storage");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "custom-img.json"),
			JSON.stringify({
				version: 1,
				name: "custom-img",
				base: "custom",
				template: "custom",
				createdAt: new Date().toISOString(),
			}),
		);
		await writeFile(join(dir, "custom-img.img"), "image");
		const result = await runCli(["run", "--storage", "custom-img", "true"], {
			env: { NOCKET_CACHE_DIR: cache },
		});
		assert.equal(result.code, 1);
		assert.match(
			result.stderr,
			/error: storage "custom-img" was created from a custom distro image/,
		);
		assert.match(result.stderr, /hint: .*Node SDK with the same \{ path \} or \{ url \} template/);
		assert.match(result.stderr, /another storage name/);
	});
});

test("nocket run streams stdout and exits 0", async () => {
	const result = await runCli(["run", "echo hello"]);
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "hello\n");
	assert.equal(result.stderr, "", "non-TTY runs print no banner or progress");
});

test("nocket run propagates the guest exit code and stderr", async () => {
	const failed = await runCli(["run", "exit 7"]);
	assert.equal(failed.code, 7);
	assert.equal(failed.stdout, "");
	assert.equal(failed.stderr, "");

	const errored = await runCli(["run", "printf err >&2; exit 3"]);
	assert.equal(errored.code, 3);
	assert.equal(errored.stdout, "");
	assert.equal(errored.stderr, "err");
});

test("nocket run maps a guest command killed by a signal to 128 + signal", async () => {
	const result = await runCli(["run", "kill -9 $$"]);
	assert.equal(result.code, 137);
	const json = await runCli(["run", "--json", "kill -9 $$"]);
	assert.equal(json.code, 137);
	assert.deepEqual(JSON.parse(json.stdout), { stdout: "", stderr: "", exitCode: null, signal: 9 });
});

test("nocket run --json prints one JSON result line and keeps the exit code", async () => {
	const ok = await runCli(["run", "--json", "echo hi"]);
	assert.equal(ok.code, 0);
	assert.equal(ok.stderr, "");
	assert.deepEqual(JSON.parse(ok.stdout), {
		stdout: "hi\n",
		stderr: "",
		exitCode: 0,
		signal: null,
	});
	assert.equal(ok.stdout.endsWith("\n"), true);
	assert.equal(ok.stdout.trimEnd().includes("\n"), false);

	const failed = await runCli(["run", "--json", "printf err >&2; exit 4"]);
	assert.equal(failed.code, 4);
	assert.deepEqual(JSON.parse(failed.stdout), {
		stdout: "",
		stderr: "err",
		exitCode: 4,
		signal: null,
	});
	assert.equal(failed.stderr, "");
});

test("nocket run --quiet keeps output clean", async () => {
	const result = await runCli(["run", "--quiet", "echo quiet"]);
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "quiet\n");
	assert.equal(result.stderr, "");
});

test("nocket run mounts the working directory at /work", async () => {
	await withTempDir(async (dir) => {
		await writeFile(join(dir, "local.txt"), "from-host-dir\n");
		const read = await runCli(["run", "cat local.txt"], { cwd: dir });
		assert.equal(read.code, 0);
		assert.equal(read.stdout, "from-host-dir\n");

		const write = await runCli(["run", "echo made-by-guest > /work/made.txt"], { cwd: dir });
		assert.equal(write.code, 0);
		assert.equal(await readFile(join(dir, "made.txt"), "utf8"), "made-by-guest\n");
	});
});

test("nocket run --allow/--deny configure network policy", async () => {
	await withTempDir(async (cache) => {
		const env = { NOCKET_CACHE_DIR: cache };
		const ok = await runCli(
			["run", "--allow", "example.com", "--deny", "169.254.169.254", "echo policy-ok"],
			{ env },
		);
		assert.equal(ok.code, 0, ok.stderr);
		assert.equal(ok.stdout, "policy-ok\n");
		const bad = await runCli(["run", "--allow", "bad host!", "true"], { env });
		assert.equal(bad.code, 1);
		assert.match(bad.stderr, /error: invalid policy\.allow pattern/);
	});
});

test("nocket run --workdir mounts another folder at /work", async () => {
	await withTempDir(async (dir) => {
		await writeFile(join(dir, "hello.txt"), "hello-workdir\n");
		const result = await runCli(["run", "--workdir", dir, "cat hello.txt"], {
			cwd: tmpdir(),
		});
		assert.equal(result.code, 0);
		assert.equal(result.stdout, "hello-workdir\n");

		const missing = await runCli(["run", "--workdir", join(dir, "nope"), "true"]);
		assert.equal(missing.code, 2);
		assert.match(missing.stderr, /error: --workdir is not a directory/);
		assert.match(missing.stderr, /hint:/);
	});
});

test("nocket run reports unknown templates and missing commands as errors", async () => {
	const unknownTemplate = await runCli(["run", "--template", "nope", "true"]);
	assert.equal(unknownTemplate.code, 1);
	assert.equal(unknownTemplate.stdout, "");
	assert.match(unknownTemplate.stderr, /error: unknown template: "nope"/);
	assert.match(
		unknownTemplate.stderr,
		/hint: Official templates: @nocket\/base, @nocket\/alpine \(aliases: base, alpine\)/,
	);

	const legacyTemplate = await runCli(["run", "--template", "python-node", "true"]);
	assert.equal(legacyTemplate.code, 1);
	assert.match(legacyTemplate.stderr, /error: template "python-node" is not built in/);
	assert.match(
		legacyTemplate.stderr,
		/hint: Boot @nocket\/alpine and install the packages yourself/,
	);
	assert.match(legacyTemplate.stderr, /\/etc\/kw-apk-enable/);
	assert.match(legacyTemplate.stderr, /sudo apk add python3 nodejs npm/);

	const missing = await runCli(["run", "definitely-not-a-command"]);
	assert.equal(missing.code, 127);
	assert.match(missing.stderr, /not found/);

	const okCommand = await runCli(["run", "true"]);
	assert.equal(okCommand.code, 0);
	assert.equal(okCommand.stdout, "");
});

test("usage errors exit 2 with hints", async () => {
	const unknownOption = await runCli(["run", "--bogus", "true"]);
	assert.equal(unknownOption.code, 2);
	assert.match(unknownOption.stderr, /error: unknown option: --bogus/);
	assert.match(unknownOption.stderr, /hint:/);

	const missingCommand = await runCli(["run"]);
	assert.equal(missingCommand.code, 2);
	assert.match(missingCommand.stderr, /error: missing command/);
	assert.match(missingCommand.stderr, /nocket run "uname -a"/);

	const conflict = await runCli(["run", "--storage", "work", "--ephemeral", "true"]);
	assert.equal(conflict.code, 2);
	assert.match(conflict.stderr, /--storage and --ephemeral/);

	const netConflict = await runCli(["run", "--no-net", "--allow", "example.com", "true"]);
	assert.equal(netConflict.code, 2);
	assert.match(netConflict.stderr, /--no-net cannot be combined with --allow or --deny/);

	const badMemory = await runCli(["run", "--memory", "10", "true"]);
	assert.equal(badMemory.code, 2);
	assert.match(badMemory.stderr, /--memory must be an integer between 64 and 65536/);

	const badTemplateInstall = await runCli(["template", "install", "nope"]);
	assert.equal(badTemplateInstall.code, 2);
	assert.match(badTemplateInstall.stderr, /error: unknown template: nope/);
	assert.match(badTemplateInstall.stderr, /@nocket\/base, @nocket\/alpine/);

	const removedBuild = await runCli(["template", "build", "base"]);
	assert.equal(removedBuild.code, 2);
	assert.match(removedBuild.stderr, /unknown template command: build/);
	assert.match(removedBuild.stderr, /template list \| install <name> \| remove <name>/);
});

test("nocket run --storage persists files and resumes the stored template", async () => {
	await withTempDir(async (cache) => {
		await withTempDir(async (cwd) => {
			const env = { NOCKET_CACHE_DIR: cache };
			const first = await runCli(["run", "--storage", "work", "echo persist > /data/note.txt"], {
				cwd,
				env,
			});
			assert.equal(first.code, 0, first.stderr);
			assert.ok(existsSync(join(cache, "storage", "work.json")));
			assert.ok(existsSync(join(cache, "storage", "work.img")));
			assert.equal(existsSync(join(cache, "storage", "work.lock")), false);

			const second = await runCli(["run", "--storage", "work", "cat /data/note.txt"], { cwd, env });
			assert.equal(second.code, 0, second.stderr);
			assert.equal(second.stdout, "persist\n");

			const mismatch = await runCli(
				["run", "--template", "@nocket/alpine", "--storage", "work", "true"],
				{ cwd, env },
			);
			assert.equal(mismatch.code, 1);
			assert.match(
				mismatch.stderr,
				/error: storage "work" belongs to @nocket\/base, not @nocket\/alpine/,
			);
			assert.match(mismatch.stderr, /hint: Boot with @nocket\/base, or use another storage name\./);
		});
	});
});

test("concurrent runs on the same storage fail fast with E_STORAGE", async () => {
	await withTempDir(async (cache) => {
		await withTempDir(async (cwd) => {
			const env = { NOCKET_CACHE_DIR: cache };
			const lockPath = join(cache, "storage", "work.lock");
			const first = runCli(["run", "--storage", "work", "sleep 4"], { cwd, env });
			const deadline = Date.now() + 8000;
			while (!existsSync(lockPath)) {
				if (Date.now() > deadline) {
					assert.fail("first nocket process never acquired the storage lock");
				}
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			const second = await runCli(["run", "--storage", "work", "echo second"], { cwd, env });
			assert.equal(second.code, 1);
			assert.match(second.stderr, /error: storage "work" is in use by process \d+/);
			assert.match(second.stderr, /hint: Wait for the other nocket process to finish/);
			const firstResult = await first;
			assert.equal(firstResult.code, 0, firstResult.stderr);
			assert.equal(existsSync(lockPath), false);
			const third = await runCli(["run", "--storage", "work", "echo third"], { cwd, env });
			assert.equal(third.code, 0, third.stderr);
			assert.equal(third.stdout, "third\n");
		});
	});
});

test("the interactive shell refuses non-TTY stdin", async () => {
	const result = await runCli([]);
	assert.equal(result.code, 2);
	assert.match(result.stderr, /error: the interactive shell needs a TTY/);
	assert.match(result.stderr, /hint: Use: nocket run/);
});

test("the built dist/cli.mjs bundle runs with the shebang intact", async () => {
	const built = await readFile(DIST_CLI, "utf8");
	assert.match(built, /^#!\/usr\/bin\/env node\n/);
	const result = await runCli(["run", "--json", "echo dist"], { entry: DIST_CLI });
	assert.equal(result.code, 0);
	assert.deepEqual(JSON.parse(result.stdout), {
		stdout: "dist\n",
		stderr: "",
		exitCode: 0,
		signal: null,
	});
});

test("nocket run streams output before the command exits", async () => {
	const child = spawn(process.execPath, [SRC_CLI, "run", "printf first; sleep 1; printf second"], {
		env: { ...process.env, NO_COLOR: "1" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	let firstChunkAt: number | undefined;
	let exitAt: number | undefined;
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		if (firstChunkAt === undefined) {
			firstChunkAt = Date.now();
		}
		stdout += chunk;
	});
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	const code = await new Promise<number | null>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (exitCode) => {
			exitAt = Date.now();
			resolve(exitCode);
		});
		child.stdin.end();
	});
	assert.equal(code, 0, stderr);
	assert.equal(stdout, "firstsecond");
	assert.ok(firstChunkAt !== undefined && exitAt !== undefined);
	assert.ok(
		exitAt - firstChunkAt >= 500,
		`first output should arrive before exit (delta ${exitAt - firstChunkAt} ms)`,
	);
});

test("nocket run interleaves stdout and stderr as they happen", async () => {
	const result = await runCli([
		"run",
		"printf out1; sleep 0.2; printf err1 >&2; sleep 0.2; printf out2",
	]);
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "out1out2");
	assert.equal(result.stderr, "err1");
});

test("nocket run --workdir follows symlinks to directories", async () => {
	await withTempDir(async (dir) => {
		const target = join(dir, "real-dir");
		await writeFile(join(dir, "placeholder"), "");
		const { mkdir } = await import("node:fs/promises");
		await mkdir(target);
		await writeFile(join(target, "inside.txt"), "through-symlink\n");
		const link = join(dir, "link-dir");
		await symlink(target, link);
		const result = await runCli(["run", "--workdir", link, "cat inside.txt"], { cwd: dir });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout, "through-symlink\n");
	});
});

test("nocket storage lists, exports, imports, replaces and removes named storages", async () => {
	await withTempDir(async (dir) => {
		const cache = join(dir, "cache");
		const cwd = join(dir, "cwd");
		await mkdir(cwd, { recursive: true });
		const env = { NOCKET_CACHE_DIR: cache };
		const run = (args: string[]) => runCli(args, { env, cwd });

		const empty = await run(["storage", "list"]);
		assert.equal(empty.code, 0);
		assert.equal(empty.stdout, "no storages\n");
		assert.equal(empty.stderr, "");
		assert.equal((await run(["storage", "list", "--json"])).stdout, "[]\n");

		const create = await run(["run", "--storage", "shop", "echo hello > /data/hello.txt"]);
		assert.equal(create.code, 0, create.stderr);

		const listed = await run(["storage", "list"]);
		assert.equal(listed.code, 0);
		assert.match(listed.stdout, /^NAME\s+TEMPLATE\s+CREATED\s+USED\s+STATUS/m);
		assert.match(listed.stdout, /shop\s+@nocket\/base\s+\d{4}-\d{2}-\d{2}\s+\S+ \S+\s+ready/);
		const jsonList = JSON.parse((await run(["storage", "list", "--json"])).stdout) as Array<
			Record<string, unknown>
		>;
		assert.equal(jsonList.length, 1);
		assert.equal(jsonList[0]?.name, "shop");
		assert.equal(jsonList[0]?.status, "ready");
		assert.equal(jsonList[0]?.template, "@nocket/base");

		const exported = await run(["storage", "export", "shop"]);
		assert.equal(exported.code, 0, exported.stderr);
		assert.match(exported.stdout, /^exported storage "shop" to .*shop\.nocket \(/);
		assert.equal(existsSync(join(cwd, "shop.nocket")), true);

		const exportedJson = await run(["storage", "export", "shop", "backup.nocket", "--json"]);
		assert.equal(exportedJson.code, 0, exportedJson.stderr);
		const exportInfo = JSON.parse(exportedJson.stdout) as Record<string, unknown>;
		assert.equal(exportInfo.name, "shop");
		assert.match(String(exportInfo.path), /\/cwd\/backup\.nocket$/);
		assert.equal(exportInfo.diskSize, 4 * 1024 * 1024 * 1024);
		assert.ok(typeof exportInfo.sha256 === "string" && exportInfo.sha256.length === 64);

		const imported = await run(["storage", "import", "backup.nocket", "--name", "restored"]);
		assert.equal(imported.code, 0, imported.stderr);
		assert.match(
			imported.stdout,
			/^imported storage "restored" from .*backup\.nocket \(@nocket\/base, \d+ blocks\)\n$/,
		);
		const readBack = await run(["run", "--storage", "restored", "cat /data/hello.txt"]);
		assert.equal(readBack.code, 0, readBack.stderr);
		assert.equal(readBack.stdout, "hello\n");

		const conflict = await run(["storage", "import", "backup.nocket", "--name", "restored"]);
		assert.equal(conflict.code, 1);
		assert.match(conflict.stderr, /error: storage "restored" already exists/);
		assert.match(conflict.stderr, /--force/);

		const change = await run(["run", "--storage", "restored", "echo changed > /data/hello.txt"]);
		assert.equal(change.code, 0, change.stderr);
		const forced = await run([
			"storage",
			"import",
			"backup.nocket",
			"--name",
			"restored",
			"--force",
			"--json",
		]);
		assert.equal(forced.code, 0, forced.stderr);
		const forceInfo = JSON.parse(forced.stdout) as Record<string, unknown>;
		assert.equal(forceInfo.replaced, true);
		assert.equal(
			(await run(["run", "--storage", "restored", "cat /data/hello.txt"])).stdout,
			"hello\n",
		);

		const removed = await run(["storage", "remove", "restored"]);
		assert.equal(removed.code, 0, removed.stderr);
		assert.match(
			removed.stdout,
			/^removed storage "restored" \(restored\.img, restored\.json\)\n$/,
		);
		const missing = await run(["storage", "remove", "restored"]);
		assert.equal(missing.code, 1);
		assert.match(missing.stderr, /error: storage "restored" does not exist/);
		assert.match(missing.stderr, /hint: Run "nocket storage list"/);

		const badUsage = await run(["storage", "list", "--force"]);
		assert.equal(badUsage.code, 2);
		assert.match(badUsage.stderr, /--force is not supported/);
		const badName = await run(["storage", "remove", "../bad"]);
		assert.equal(badName.code, 2);
		assert.match(badName.stderr, /invalid storage name/);
	});
});
