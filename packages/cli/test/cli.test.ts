import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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
	const dir = await mkdtemp(join(tmpdir(), "vmly-cli-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("vmly --help prints usage with examples and exits 0", async () => {
	const result = await runCli(["--help"]);
	assert.equal(result.code, 0);
	assert.match(result.stdout, /vmly — a portable Linux machine in WebAssembly/);
	assert.match(result.stdout, /vmly run \[options\]/);
	assert.match(result.stdout, /Examples:/);
	assert.equal(result.stderr, "");
});

test("vmly --version prints the package version", async () => {
	const result = await runCli(["--version"]);
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "0.1.0\n");
	assert.equal(result.stderr, "");
});

test("vmly template list prints the built-in templates", async () => {
	const result = await runCli(["template", "list"]);
	assert.equal(result.code, 0);
	const lines = result.stdout.trimEnd().split("\n");
	assert.equal(lines.length, 4);
	assert.match(lines[0] ?? "", /^base\s+Base shell/);
	assert.match(lines[1] ?? "", /^alpine\s+Alpine Linux/);
	assert.match(lines[2] ?? "", /^python-node\s+.*python3, nodejs and npm/);
	assert.match(lines[3] ?? "", /^ffmpeg\s+.*ffmpeg/);
	assert.equal(result.stderr, "");
});

test("vmly run streams stdout and exits 0", async () => {
	const result = await runCli(["run", "echo hello"]);
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "hello\n");
	assert.equal(result.stderr, "", "non-TTY runs print no banner or progress");
});

test("vmly run propagates the guest exit code and stderr", async () => {
	const failed = await runCli(["run", "exit 7"]);
	assert.equal(failed.code, 7);
	assert.equal(failed.stdout, "");
	assert.equal(failed.stderr, "");

	const errored = await runCli(["run", "printf err >&2; exit 3"]);
	assert.equal(errored.code, 3);
	assert.equal(errored.stdout, "");
	assert.equal(errored.stderr, "err");
});

test("vmly run maps a guest command killed by a signal to 128 + signal", async () => {
	const result = await runCli(["run", "kill -9 $$"]);
	assert.equal(result.code, 137);
	const json = await runCli(["run", "--json", "kill -9 $$"]);
	assert.equal(json.code, 137);
	assert.deepEqual(JSON.parse(json.stdout), { stdout: "", stderr: "", exitCode: null, signal: 9 });
});

test("vmly run --json prints one JSON result line and keeps the exit code", async () => {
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

test("vmly run --quiet keeps output clean", async () => {
	const result = await runCli(["run", "--quiet", "echo quiet"]);
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "quiet\n");
	assert.equal(result.stderr, "");
});

test("vmly run mounts the working directory at /work", async () => {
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

test("vmly run --workdir mounts another folder at /work", async () => {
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

test("vmly run reports unknown templates and missing commands as errors", async () => {
	const unknownTemplate = await runCli(["run", "--template", "nope", "true"]);
	assert.equal(unknownTemplate.code, 1);
	assert.equal(unknownTemplate.stdout, "");
	assert.match(unknownTemplate.stderr, /error: unknown template: "nope"/);
	assert.match(
		unknownTemplate.stderr,
		/hint: Use a built-in template \(base, alpine, python-node, ffmpeg\)/,
	);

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
	assert.match(missingCommand.stderr, /vmly run "uname -a"/);

	const conflict = await runCli(["run", "--storage", "work", "--ephemeral", "true"]);
	assert.equal(conflict.code, 2);
	assert.match(conflict.stderr, /--storage and --ephemeral/);

	const badMemory = await runCli(["run", "--memory", "10", "true"]);
	assert.equal(badMemory.code, 2);
	assert.match(badMemory.stderr, /--memory must be an integer between 64 and 65536/);

	const badTemplateBuild = await runCli(["template", "build", "nope"]);
	assert.equal(badTemplateBuild.code, 2);
	assert.match(badTemplateBuild.stderr, /error: unknown template: nope/);
});

test("the interactive shell refuses non-TTY stdin", async () => {
	const result = await runCli([]);
	assert.equal(result.code, 2);
	assert.match(result.stderr, /error: the interactive shell needs a TTY/);
	assert.match(result.stderr, /hint: Use: vmly run/);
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

test("vmly run streams output before the command exits", async () => {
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

test("vmly run interleaves stdout and stderr as they happen", async () => {
	const result = await runCli([
		"run",
		"printf out1; sleep 0.2; printf err1 >&2; sleep 0.2; printf out2",
	]);
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "out1out2");
	assert.equal(result.stderr, "err1");
});

test("vmly run --workdir follows symlinks to directories", async () => {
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
