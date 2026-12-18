/**
 * The Nocket MCP server: one lazy sandbox machine, serialized tool calls and
 * safe-by-default configuration. Tool handlers return text content; Nocket
 * errors become MCP tool errors (`isError: true`) with code + hint.
 */
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/server";
import {
	type BootOptions,
	createNode,
	type ExecOptions,
	type ExecResult,
	isMachineError,
	type Machine,
	MachineError,
	nodeFs,
} from "@nocket/node";
import * as z from "zod/v4";
import { MCP_VERSION, type McpConfig, type McpMount } from "./config.ts";

export interface McpToolTextResult {
	[key: string]: unknown;
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
}

export interface NocketMcpServer {
	readonly server: McpServer;
	readonly config: McpConfig;
	/** Current machine state ("stopped" before the first boot or after stop). */
	state(): "running" | "stopped";
	/** Stop the machine, clear timers and close the MCP server connection. */
	close(): Promise<void>;
}

function textResult(text: string): McpToolTextResult {
	return { content: [{ type: "text", text }] };
}

function toolFailure(text: string): McpToolTextResult {
	return { content: [{ type: "text", text }], isError: true };
}

function errorResult(error: unknown): McpToolTextResult {
	if (isMachineError(error)) {
		return toolFailure(
			`${error.code}: ${error.message}${error.hint !== undefined ? `\nHint: ${error.hint}` : ""}`,
		);
	}
	return toolFailure(`Error: ${error instanceof Error ? error.message : String(error)}`);
}

/** Resolve a guest path against `/work`, normalizing `.`/`..` without touching the host. */
function resolveGuestPath(raw: string): string {
	if (raw.includes("\0")) {
		throw new MachineError("E_OPTION", "path must not contain NUL bytes");
	}
	const base = raw.startsWith("/") ? raw : `/work/${raw}`;
	const parts: string[] = [];
	for (const part of base.split("/")) {
		if (part === "" || part === ".") {
			continue;
		}
		if (part === "..") {
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	return `/${parts.join("/")}`;
}

function formatExecResult(result: ExecResult, durationMs: number): string {
	const parts: string[] = [];
	const stdout = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
	const stderr = result.stderr.endsWith("\n") ? result.stderr.slice(0, -1) : result.stderr;
	if (stdout.length > 0) {
		parts.push(stdout);
	}
	if (stderr.length > 0) {
		parts.push(`[stderr]\n${stderr}`);
	}
	const status =
		result.exitCode !== null ? `exit ${result.exitCode}` : `signal ${result.signal ?? "unknown"}`;
	parts.push(`[${status} · ${Math.round(durationMs)} ms]`);
	return parts.join("\n");
}

async function validateMounts(mounts: readonly McpMount[]): Promise<void> {
	for (const mount of mounts) {
		let stats: Stats;
		try {
			stats = await stat(mount.host);
		} catch {
			throw new MachineError(
				"E_OPTION",
				`mount host directory for ${mount.guest} does not exist: ${mount.host}`,
			);
		}
		if (!stats.isDirectory()) {
			throw new MachineError(
				"E_OPTION",
				`mount host path for ${mount.guest} is not a directory: ${mount.host}`,
			);
		}
	}
}

export function createNocketMcpServer(config: McpConfig): NocketMcpServer {
	const { Machine } = createNode(
		config.cacheDir !== undefined ? { cacheDir: config.cacheDir } : {},
	);
	const server = new McpServer({ name: "nocket", version: MCP_VERSION });

	let machine: Machine | null = null;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	let closing: Promise<void> | undefined;
	let queueTail: Promise<unknown> = Promise.resolve();

	const clearIdle = (): void => {
		if (idleTimer !== undefined) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
	};

	const armIdle = (): void => {
		clearIdle();
		if (closed || config.idleTimeoutMs <= 0 || machine === null) {
			return;
		}
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			void enqueue(async () => {
				if (closed) {
					return;
				}
				await stopMachine();
			}).catch(() => undefined);
		}, config.idleTimeoutMs);
		if (typeof idleTimer.unref === "function") {
			idleTimer.unref();
		}
	};

	const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
		const run = queueTail.then(operation, operation);
		queueTail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const bootOptions = (): BootOptions => {
		const options: BootOptions = {
			template: config.template,
			storage: config.storage === "ephemeral" ? "ephemeral" : { name: config.storage },
			memoryMiB: config.memoryMiB,
			cpus: config.cpus,
			net: config.network === "off" ? "off" : "auto",
		};
		if (config.network === "on" && (config.allow.length > 0 || config.deny.length > 0)) {
			options.policy = {
				...(config.allow.length > 0 ? { allow: [...config.allow] } : {}),
				...(config.deny.length > 0 ? { deny: [...config.deny] } : {}),
			};
		}
		if (config.mounts.length > 0) {
			const mounts: Record<string, ReturnType<typeof nodeFs>> = {};
			for (const mount of config.mounts) {
				mounts[mount.guest] = nodeFs(mount.host);
			}
			options.mounts = mounts;
		}
		return options;
	};

	const ensureMachine = async (): Promise<Machine> => {
		if (closed) {
			throw new MachineError("E_OPTION", "the nocket MCP server is shutting down");
		}
		if (machine !== null && machine.state === "running") {
			return machine;
		}
		await validateMounts(config.mounts);
		const vm = await Machine.boot(bootOptions());
		machine = vm;
		return vm;
	};

	const stopMachine = async (): Promise<boolean> => {
		clearIdle();
		const vm = machine;
		if (vm === null) {
			return false;
		}
		if (vm.state === "running") {
			await vm.stop();
		}
		machine = null;
		return true;
	};

	const shutdown = (closeServer: boolean): Promise<void> => {
		if (closing !== undefined) {
			return closing;
		}
		closed = true;
		clearIdle();
		closing = (async () => {
			try {
				await stopMachine();
			} catch {
				machine = null;
			}
			if (closeServer) {
				try {
					await server.close();
				} catch {
					// The transport may already be closed.
				}
			}
		})();
		return closing;
	};

	server.server.onclose = () => {
		void shutdown(false);
	};

	const runOperation = (
		operation: () => Promise<McpToolTextResult>,
		options: { touchIdle?: boolean } = {},
	): Promise<McpToolTextResult> => {
		const touchIdle = options.touchIdle !== false;
		if (closed) {
			return Promise.resolve(
				errorResult(new MachineError("E_OPTION", "the nocket MCP server is closing")),
			);
		}
		return enqueue(async () => {
			if (closed) {
				return errorResult(new MachineError("E_OPTION", "the nocket MCP server is closing"));
			}
			if (touchIdle) {
				clearIdle();
			}
			try {
				return await operation();
			} catch (error) {
				return errorResult(error);
			} finally {
				if (!closed && touchIdle) {
					armIdle();
				}
			}
		});
	};

	const statusSnapshot = () => {
		const info = machine !== null && machine.state === "running" ? machine.info : null;
		return {
			state: info === null ? "stopped" : "running",
			booted: machine !== null,
			config: {
				template: config.template,
				storage: config.storage,
				memoryMiB: config.memoryMiB,
				cpus: config.cpus,
				network: config.network,
				allow: [...config.allow],
				deny: [...config.deny],
				mounts: config.mounts.map((mount) => ({ ...mount })),
				...(config.cacheDir !== undefined ? { cacheDir: config.cacheDir } : {}),
				idleTimeoutMs: config.idleTimeoutMs,
				execTimeoutMs: config.execTimeoutMs,
				maxExecTimeoutMs: config.maxExecTimeoutMs,
				maxOutputBytes: config.maxOutputBytes,
			},
			info,
		};
	};

	server.registerTool(
		"sandbox_status",
		{
			title: "Sandbox status",
			description:
				"Report the Nocket sandbox configuration and whether the Linux machine is running. Does not boot the machine.",
			inputSchema: z.object({}),
		},
		async () =>
			runOperation(async () => textResult(JSON.stringify(statusSnapshot(), null, 2)), {
				touchIdle: false,
			}),
	);

	server.registerTool(
		"sandbox_boot",
		{
			title: "Boot sandbox",
			description:
				"Boot the Linux sandbox machine (other tools boot it lazily too). Returns machine info.",
			inputSchema: z.object({}),
		},
		async () =>
			runOperation(async () => {
				await ensureMachine();
				return textResult(JSON.stringify(statusSnapshot(), null, 2));
			}),
	);

	server.registerTool(
		"sandbox_stop",
		{
			title: "Stop sandbox",
			description:
				"Stop the running sandbox machine gracefully (flushes disks and releases the named storage lock).",
			inputSchema: z.object({}),
		},
		async () =>
			runOperation(async () => {
				const stopped = await stopMachine();
				return textResult(stopped ? "Machine stopped." : "Machine was not running.");
			}),
	);

	server.registerTool(
		"sandbox_exec",
		{
			title: "Run a command in the sandbox",
			description:
				"Run a shell command (`sh -lc <command>`) inside the guest Linux machine. Non-zero exits are normal results: stdout, stderr and the exit status are included in the text. Nocket errors (timeout, output limit, boot failure) are tool errors.",
			inputSchema: z.object({
				command: z.string().min(1).describe("Shell command to run in the guest."),
				cwd: z
					.string()
					.min(1)
					.optional()
					.describe("Guest working directory (absolute, or relative to /work). Default /work."),
				timeoutMs: z
					.number()
					.int()
					.min(100)
					.max(config.maxExecTimeoutMs)
					.optional()
					.describe(
						`Command timeout in milliseconds (default ${config.execTimeoutMs}, max ${config.maxExecTimeoutMs}).`,
					),
				maxOutputBytes: z
					.number()
					.int()
					.min(1)
					.max(config.maxOutputBytes)
					.optional()
					.describe(
						`Maximum bytes of stdout and stderr each (default/max ${config.maxOutputBytes}).`,
					),
				stdin: z.string().optional().describe("Optional stdin passed to the command."),
			}),
		},
		async (args) =>
			runOperation(async () => {
				const vm = await ensureMachine();
				const options: ExecOptions = {
					timeout: args.timeoutMs ?? config.execTimeoutMs,
					maxOutputBytes: args.maxOutputBytes ?? config.maxOutputBytes,
					...(args.cwd !== undefined ? { cwd: resolveGuestPath(args.cwd) } : {}),
					...(args.stdin !== undefined ? { input: args.stdin } : {}),
				};
				const started = performance.now();
				const result = await vm.exec(args.command, options);
				const duration = performance.now() - started;
				return textResult(formatExecResult(result, duration));
			}),
	);

	server.registerTool(
		"sandbox_write_file",
		{
			title: "Write a file in the sandbox",
			description:
				"Write UTF-8 text to a file in the guest (relative paths are resolved against /work). Parent directories are created; permissions follow the guest default user.",
			inputSchema: z.object({
				path: z.string().min(1).describe("Guest file path (absolute, or relative to /work)."),
				content: z.string().describe("UTF-8 file content to write."),
			}),
		},
		async (args) =>
			runOperation(async () => {
				const vm = await ensureMachine();
				const target = resolveGuestPath(args.path);
				const result = await vm.exec(
					"sh",
					["-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "nocket-mcp", target],
					{
						input: args.content,
						timeout: config.execTimeoutMs,
						maxOutputBytes: config.maxOutputBytes,
						cwd: "/work",
					},
				);
				if (result.exitCode !== 0 || result.signal !== null) {
					return toolFailure(
						`write_file failed for ${target}: ${result.stderr.trim() || `exit ${result.exitCode ?? result.signal}`}`,
					);
				}
				const bytes = new TextEncoder().encode(args.content).byteLength;
				return textResult(`Wrote ${bytes} bytes to ${target}.`);
			}),
	);

	server.registerTool(
		"sandbox_read_file",
		{
			title: "Read a file in the sandbox",
			description:
				"Read a UTF-8 text file from the guest (relative paths are resolved against /work). Fails if the file exceeds the configured output cap; use sandbox_exec with head/tail for large files.",
			inputSchema: z.object({
				path: z.string().min(1).describe("Guest file path (absolute, or relative to /work)."),
			}),
		},
		async (args) =>
			runOperation(async () => {
				const vm = await ensureMachine();
				const target = resolveGuestPath(args.path);
				let result: ExecResult;
				try {
					result = await vm.exec("sh", ["-c", 'cat "$1"', "nocket-mcp", target], {
						timeout: config.execTimeoutMs,
						maxOutputBytes: config.maxOutputBytes,
						cwd: "/work",
					});
				} catch (error) {
					if (isMachineError(error) && error.code === "E_IO") {
						throw new MachineError("E_IO", error.message, {
							hint: `The file is larger than maxOutputBytes (${config.maxOutputBytes}). Use sandbox_exec with head -c / tail -c to read a slice.`,
							cause: error,
						});
					}
					throw error;
				}
				if (result.exitCode !== 0 || result.signal !== null) {
					return toolFailure(
						`read_file failed for ${target}: ${result.stderr.trim() || `exit ${result.exitCode ?? result.signal}`}`,
					);
				}
				return textResult(result.stdout);
			}),
	);

	return {
		server,
		config,
		state: () => (machine !== null && machine.state === "running" ? "running" : "stopped"),
		close: () => shutdown(true),
	};
}
