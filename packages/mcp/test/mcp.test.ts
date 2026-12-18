import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createNode } from "@nocket/node";
import packageJson from "../package.json" with { type: "json" };

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DIST_CLI = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const ENGINE_VERSION = "0.3.0-261211-8c60aa6";
const ALPINE_SOURCE = fileURLToPath(
	new URL(`../../../distros/alpine-${ENGINE_VERSION}.erofs`, import.meta.url),
);

interface Session {
	client: Client;
	transport: StdioClientTransport;
	stderr: () => string;
	close: () => Promise<void>;
}

interface ToolReply {
	text: string;
	isError: boolean;
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "nocket-mcp-test-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function startServer(
	args: string[],
	options: { cacheDir: string; cwd?: string },
): Promise<Session> {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [CLI, "--cache-dir", options.cacheDir, ...args],
		env: { ...process.env, NO_COLOR: "1" },
		...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
		stderr: "pipe",
	});
	let stderr = "";
	transport.stderr?.on("data", (chunk: Buffer | string) => {
		stderr += String(chunk);
	});
	const client = new Client({ name: "nocket-mcp-test", version: "0.0.0" });
	await client.connect(transport);
	let closed = false;
	return {
		client,
		transport,
		stderr: () => stderr,
		async close() {
			if (closed) {
				return;
			}
			closed = true;
			await client.close().catch(() => undefined);
			await transport.close().catch(() => undefined);
		},
	};
}

async function callTool(
	session: Session,
	name: string,
	args: Record<string, unknown> = {},
): Promise<ToolReply> {
	const result = await session.client.callTool({ name, arguments: args });
	const content = Array.isArray(result.content) ? result.content : [];
	const text = content
		.map((block) =>
			block !== null && typeof block === "object" && block.type === "text" && "text" in block
				? String(block.text)
				: "",
		)
		.join("");
	return { text, isError: result.isError === true };
}

function runCliProcess(
	args: string[],
	env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CLI, ...args], {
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

async function waitForExit(pid: number | null, timeoutMs = 5000): Promise<void> {
	if (pid === null) {
		return;
	}
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		if (Date.now() > deadline) {
			throw new Error(`process ${pid} did not exit within ${timeoutMs} ms`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function seedAlpineCache(cacheDir: string): Promise<void> {
	const dir = join(cacheDir, "distros", `v${ENGINE_VERSION}`);
	await mkdir(dir, { recursive: true });
	const target = join(dir, "alpine.erofs");
	await copyFile(ALPINE_SOURCE, target);
	const size = statSync(target).size;
	const sha256 = createHash("sha256")
		.update(await readFile(target))
		.digest("hex");
	await writeFile(
		join(dir, "distros.json"),
		JSON.stringify({ distros: [{ name: "alpine", file: "alpine.erofs", size, sha256 }] }),
	);
}

test("MCP client can list tools, exec, write/read files, bound output and stop a base sandbox", async () => {
	await withTempDir(async (cacheDir) => {
		const session = await startServer(
			[
				"--template",
				"@nocket/base",
				"--max-output-bytes",
				"4096",
				"--exec-timeout",
				"30",
				"--idle-timeout",
				"0",
			],
			{ cacheDir },
		);
		const pid = session.transport.pid;
		try {
			const tools = await session.client.listTools();
			assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
				"sandbox_boot",
				"sandbox_exec",
				"sandbox_read_file",
				"sandbox_status",
				"sandbox_stop",
				"sandbox_write_file",
			]);
			for (const tool of tools.tools) {
				assert.ok(tool.description !== undefined && tool.description.length > 0);
				assert.ok(tool.inputSchema !== undefined);
			}

			const initial = await callTool(session, "sandbox_status");
			assert.equal(initial.isError, false);
			const initialStatus = JSON.parse(initial.text) as {
				state: string;
				booted: boolean;
				config: Record<string, unknown>;
				info: unknown;
			};
			assert.equal(initialStatus.state, "stopped");
			assert.equal(initialStatus.booted, false);
			assert.equal(initialStatus.info, null);
			assert.equal(initialStatus.config.template, "@nocket/base");
			assert.equal(initialStatus.config.storage, "ephemeral");
			assert.equal(initialStatus.config.memoryMiB, 1024);
			assert.equal(initialStatus.config.cpus, 1);
			assert.equal(initialStatus.config.network, "off");
			assert.equal(initialStatus.config.maxOutputBytes, 4096);
			assert.equal(initialStatus.config.execTimeoutMs, 30_000);

			const exec = await callTool(session, "sandbox_exec", {
				command: "echo hello; echo warn >&2; exit 3",
			});
			assert.equal(exec.isError, false);
			assert.match(exec.text, /^hello\n\[stderr\]\nwarn\n\[exit 3 · \d+ ms\]$/);

			const stdinExec = await callTool(session, "sandbox_exec", {
				command: "cat",
				stdin: "from-stdin\n",
			});
			assert.match(stdinExec.text, /^from-stdin\n\[exit 0 · \d+ ms\]$/);

			const afterBoot = JSON.parse((await callTool(session, "sandbox_status")).text) as {
				state: string;
				booted: boolean;
				info: { template: string; network: string } | null;
			};
			assert.equal(afterBoot.state, "running");
			assert.equal(afterBoot.booted, true);
			assert.equal(afterBoot.info?.template, "@nocket/base");
			assert.equal(afterBoot.info?.network, "off");

			const content = "line one\nquotes ' \" $HOME $(id) `id`\nline three";
			const write = await callTool(session, "sandbox_write_file", {
				path: "deep/nested/note.txt",
				content,
			});
			assert.equal(write.isError, false);
			assert.match(write.text, /^Wrote \d+ bytes to \/work\/deep\/nested\/note\.txt\.$/);
			const read = await callTool(session, "sandbox_read_file", {
				path: "/work/deep/nested/note.txt",
			});
			assert.equal(read.isError, false);
			assert.equal(read.text, content);

			const spacedPath = "/home/user/a b.txt";
			const spacedContent = "spaced content";
			assert.equal(
				(
					await callTool(session, "sandbox_write_file", {
						path: spacedPath,
						content: spacedContent,
					})
				).isError,
				false,
			);
			assert.equal(
				(await callTool(session, "sandbox_read_file", { path: spacedPath })).text,
				spacedContent,
			);

			const missing = await callTool(session, "sandbox_read_file", { path: "nope.txt" });
			assert.equal(missing.isError, true);
			assert.match(missing.text, /read_file failed for \/work\/nope\.txt/);

			const remove = await callTool(session, "sandbox_exec", {
				command: "rm -rf /work/deep && test ! -e /work/deep",
			});
			assert.equal(remove.isError, false);
			assert.match(remove.text, /\[exit 0 · \d+ ms\]$/);
			const deleted = await callTool(session, "sandbox_read_file", {
				path: "deep/nested/note.txt",
			});
			assert.equal(deleted.isError, true);

			const timeout = await callTool(session, "sandbox_exec", {
				command: "sleep 5",
				timeoutMs: 150,
			});
			assert.equal(timeout.isError, true);
			assert.match(timeout.text, /E_TIMEOUT/);
			const afterTimeout = await callTool(session, "sandbox_exec", { command: "echo alive" });
			assert.match(afterTimeout.text, /^alive\n\[exit 0 · \d+ ms\]$/);

			const overflow = await callTool(session, "sandbox_exec", {
				command: "yes",
				maxOutputBytes: 512,
			});
			assert.equal(overflow.isError, true);
			assert.match(overflow.text, /E_IO/);
			const afterOverflow = await callTool(session, "sandbox_exec", { command: "echo alive2" });
			assert.match(afterOverflow.text, /^alive2\n\[exit 0 · \d+ ms\]$/);

			await callTool(session, "sandbox_write_file", {
				path: "big.txt",
				content: "x".repeat(6000),
			});
			const tooBig = await callTool(session, "sandbox_read_file", { path: "big.txt" });
			assert.equal(tooBig.isError, true);
			assert.match(tooBig.text, /E_IO/);
			assert.match(tooBig.text, /maxOutputBytes \(4096\)/);
			assert.match(tooBig.text, /head -c/);

			const invalidArgs = await callTool(session, "sandbox_exec", {});
			assert.equal(invalidArgs.isError, true);
			const tooLong = await callTool(session, "sandbox_exec", {
				command: "echo nope",
				timeoutMs: 999_999,
			});
			assert.equal(tooLong.isError, true);

			const stop = await callTool(session, "sandbox_stop");
			assert.equal(stop.isError, false);
			assert.equal(stop.text, "Machine stopped.");
			const stoppedStatus = JSON.parse((await callTool(session, "sandbox_status")).text) as {
				state: string;
			};
			assert.equal(stoppedStatus.state, "stopped");
			const stopAgain = await callTool(session, "sandbox_stop");
			assert.equal(stopAgain.text, "Machine was not running.");
			const boot = await callTool(session, "sandbox_boot");
			assert.equal(boot.isError, false);
			assert.equal((JSON.parse(boot.text) as { state: string }).state, "running");
			await callTool(session, "sandbox_stop");
		} finally {
			await session.close();
		}
		await waitForExit(pid);
		assert.equal(session.stderr(), "");
	});
});

test("MCP sandbox mounts host directories, validates mount targets and handles stdin EOF", async () => {
	await withTempDir(async (dir) => {
		const cacheDir = join(dir, "cache");
		const hostDir = join(dir, "workspace");
		await mkdir(hostDir, { recursive: true });
		await writeFile(join(hostDir, "host.txt"), "from-host\n");
		const session = await startServer(
			["--template", "@nocket/base", "--mount", `/workspace=${hostDir}`, "--idle-timeout", "0"],
			{ cacheDir },
		);
		try {
			const readHost = await callTool(session, "sandbox_exec", {
				command: "cat /workspace/host.txt",
			});
			assert.match(readHost.text, /^from-host\n\[exit 0/);
			const writeGuest = await callTool(session, "sandbox_write_file", {
				path: "/workspace/from-guest.txt",
				content: "guest-write",
			});
			assert.equal(writeGuest.isError, false);
			assert.equal(await readFile(join(hostDir, "from-guest.txt"), "utf8"), "guest-write");
			await callTool(session, "sandbox_exec", {
				command: "echo shell-write > /workspace/shell.txt",
			});
			assert.equal(await readFile(join(hostDir, "shell.txt"), "utf8"), "shell-write\n");
			const status = JSON.parse((await callTool(session, "sandbox_status")).text) as {
				config: { mounts: Array<{ guest: string; host: string }> };
			};
			assert.deepEqual(status.config.mounts, [{ guest: "/workspace", host: hostDir }]);
			await callTool(session, "sandbox_stop");
		} finally {
			await session.close();
		}
		await waitForExit(session.transport.pid);

		const broken = await startServer(
			[
				"--template",
				"@nocket/base",
				"--mount",
				`/workspace=${join(dir, "missing-host-dir")}`,
				"--idle-timeout",
				"0",
			],
			{ cacheDir },
		);
		try {
			const failed = await callTool(broken, "sandbox_exec", { command: "echo nope" });
			assert.equal(failed.isError, true);
			assert.match(failed.text, /E_OPTION/);
			assert.match(failed.text, /mount host directory for \/workspace does not exist/);
		} finally {
			await broken.close();
		}
		await waitForExit(broken.transport.pid);

		// Closing stdin before any request must still exit cleanly.
		const eof = await runCliProcess(["--template", "@nocket/base", "--cache-dir", cacheDir], {});
		assert.equal(eof.code, 0, eof.stderr);
		assert.equal(eof.stderr, "");
	});
});

test("MCP network is off by default and --net on / --allow enable the guest network device", async () => {
	await withTempDir(async (cacheDir) => {
		const offline = await startServer(["--template", "@nocket/base", "--idle-timeout", "0"], {
			cacheDir,
		});
		try {
			const dev = await callTool(offline, "sandbox_exec", { command: "cat /proc/net/dev" });
			assert.equal(dev.isError, false);
			assert.match(dev.text, /\blo:/);
			assert.doesNotMatch(dev.text, /\beth0:/);
		} finally {
			await offline.close();
		}
		await waitForExit(offline.transport.pid);

		const online = await startServer(
			["--template", "@nocket/base", "--allow", "dl-cdn.alpinelinux.org", "--idle-timeout", "0"],
			{ cacheDir },
		);
		try {
			const status = JSON.parse((await callTool(online, "sandbox_status")).text) as {
				config: { network: string; allow: string[] };
			};
			assert.equal(status.config.network, "on");
			assert.deepEqual(status.config.allow, ["dl-cdn.alpinelinux.org"]);
			const dev = await callTool(online, "sandbox_exec", { command: "cat /proc/net/dev" });
			assert.equal(dev.isError, false);
			assert.match(dev.text, /\beth0:/);
			await callTool(online, "sandbox_stop");
		} finally {
			await online.close();
		}
		await waitForExit(online.transport.pid);
	});
});

test("MCP persistent storage survives restarts, enforces locks and releases on close", async () => {
	await withTempDir(async (dir) => {
		const cacheDir = join(dir, "cache");
		const first = await startServer(
			["--template", "@nocket/base", "--storage", "work", "--idle-timeout", "0"],
			{ cacheDir },
		);
		try {
			const wrote = await callTool(first, "sandbox_exec", {
				command: "mkdir -p /data && echo kept > /data/keep.txt",
			});
			assert.equal(wrote.isError, false);

			const second = await startServer(
				["--template", "@nocket/base", "--storage", "work", "--idle-timeout", "0"],
				{ cacheDir },
			);
			try {
				const locked = await callTool(second, "sandbox_exec", { command: "cat /data/keep.txt" });
				assert.equal(locked.isError, true);
				assert.match(locked.text, /E_STORAGE/);
				assert.match(locked.text, /in use by process/);

				await callTool(first, "sandbox_stop");
				const resumed = await callTool(second, "sandbox_exec", { command: "cat /data/keep.txt" });
				assert.equal(resumed.isError, false);
				assert.match(resumed.text, /^kept\n\[exit 0/);
				const status = JSON.parse((await callTool(second, "sandbox_status")).text) as {
					config: { storage: string };
					info: { storage: string; template: string };
				};
				assert.equal(status.config.storage, "work");
				assert.equal(status.info.storage, "work");
				assert.equal(status.info.template, "@nocket/base");
				await callTool(second, "sandbox_stop");
			} finally {
				await second.close();
			}
			await waitForExit(second.transport.pid);
		} finally {
			await first.close();
		}
		await waitForExit(first.transport.pid);

		// All MCP processes are gone: the storage lock is released and the disk is bootable.
		const { Machine } = createNode({ cacheDir });
		const vm = await Machine.boot({ storage: { name: "work" } });
		try {
			assert.equal((await vm.exec("cat /data/keep.txt")).stdout, "kept\n");
		} finally {
			await vm.stop();
		}
		assert.equal(existsSync(join(cacheDir, "storage", "work.img")), true);
	});
});

test("MCP idle timeout stops an idle machine and releases its storage", async () => {
	await withTempDir(async (cacheDir) => {
		const session = await startServer(
			["--template", "@nocket/base", "--storage", "idle", "--idle-timeout", "1"],
			{ cacheDir },
		);
		try {
			const exec = await callTool(session, "sandbox_exec", {
				command: "echo warmed > /data/idle.txt",
			});
			assert.equal(exec.isError, false);
			let state = "running";
			const deadline = Date.now() + 6000;
			while (Date.now() < deadline) {
				const status = JSON.parse((await callTool(session, "sandbox_status")).text) as {
					state: string;
				};
				state = status.state;
				if (state === "stopped") {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 150));
			}
			assert.equal(state, "stopped");

			const { Machine } = createNode({ cacheDir });
			const vm = await Machine.boot({ storage: { name: "idle" } });
			try {
				assert.equal((await vm.exec("cat /data/idle.txt")).stdout, "warmed\n");
			} finally {
				await vm.stop();
			}
		} finally {
			await session.close();
		}
		await waitForExit(session.transport.pid);
	});
});

test("MCP default Alpine template boots offline from a seeded cache and supports apk", async () => {
	await withTempDir(async (cacheDir) => {
		await seedAlpineCache(cacheDir);
		const session = await startServer(["--idle-timeout", "0"], { cacheDir });
		try {
			const status = JSON.parse((await callTool(session, "sandbox_status")).text) as {
				config: { template: string; storage: string; network: string };
			};
			assert.equal(status.config.template, "@nocket/alpine");
			assert.equal(status.config.storage, "ephemeral");
			assert.equal(status.config.network, "off");
			const osRelease = await callTool(session, "sandbox_exec", {
				command: "cat /etc/os-release",
			});
			assert.equal(osRelease.isError, false);
			assert.match(osRelease.text, /ID=alpine/);
			assert.match(osRelease.text, /Alpine Linux/);
			const apk = await callTool(session, "sandbox_exec", { command: "apk --version" });
			assert.equal(apk.isError, false);
			assert.match(apk.text, /apk-tools/);
			await callTool(session, "sandbox_stop");
		} finally {
			await session.close();
		}
		await waitForExit(session.transport.pid);
	});
});

test("nocket-mcp CLI prints help/version and rejects bad usage with exit 2", async () => {
	const help = await runCliProcess(["--help"], {});
	assert.equal(help.code, 0);
	assert.match(help.stdout, /nocket-mcp .*— Nocket MCP sandbox server \(stdio\)/);
	assert.match(help.stdout, /sandbox_exec/);
	assert.match(help.stdout, /--mount <guest=host>/);
	assert.equal(help.stderr, "");

	const version = await runCliProcess(["--version"], {});
	assert.equal(version.code, 0);
	assert.equal(version.stdout, `${packageJson.version}\n`);

	const distVersion = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
		(resolve, reject) => {
			const child = spawn(process.execPath, [DIST_CLI, "--version"], {
				stdio: ["ignore", "pipe", "pipe"],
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
		},
	);
	assert.equal(distVersion.code, 0);
	assert.equal(distVersion.stdout, `${packageJson.version}\n`);

	const bad = await runCliProcess(["--net", "maybe"], {});
	assert.equal(bad.code, 2);
	assert.match(bad.stderr, /^error: --net must be "off" or "on"/);
	assert.match(bad.stderr, /\nhint: /);
	const unknown = await runCliProcess(["--nope"], {});
	assert.equal(unknown.code, 2);
	assert.match(unknown.stderr, /error: unknown option: --nope/);
});
