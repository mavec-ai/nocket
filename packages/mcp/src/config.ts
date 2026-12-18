/**
 * Configuration and CLI argument parsing for `@nocket/mcp`.
 *
 * Defaults are safe: `@nocket/alpine`, ephemeral storage, network off, no host
 * mounts. Network, persistent storage and mounts are explicit opt-ins.
 */
import { resolve } from "node:path";
import type { OfficialTemplateName } from "@nocket/node";
import { officialTemplate } from "@nocket/node";
import packageJson from "../package.json" with { type: "json" };

const STORAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MEMORY_RANGE = { min: 64, max: 65536 };
const CPU_RANGE = { min: 1, max: 16 };
const MAX_OUTPUT_LIMIT = 64 * 1024 * 1024;

export interface McpMount {
	/** Absolute guest path (never "/"). */
	readonly guest: string;
	/** Absolute host directory path. */
	readonly host: string;
}

export interface McpConfig {
	readonly template: OfficialTemplateName;
	/** Storage name, or "ephemeral". */
	readonly storage: string;
	readonly memoryMiB: number;
	readonly cpus: number;
	readonly network: "off" | "on";
	readonly allow: readonly string[];
	readonly deny: readonly string[];
	readonly mounts: readonly McpMount[];
	readonly cacheDir?: string;
	/** Stop an idle running machine after this many milliseconds (0 disables). */
	readonly idleTimeoutMs: number;
	/** Default timeout for sandbox_exec / file operations. */
	readonly execTimeoutMs: number;
	/** Upper bound a tool call may request for timeoutMs. */
	readonly maxExecTimeoutMs: number;
	/** Default and upper bound for captured output bytes per stream. */
	readonly maxOutputBytes: number;
}

export type ParsedMcpArgs =
	| { readonly kind: "run"; readonly config: McpConfig }
	| { readonly kind: "help" }
	| { readonly kind: "version" };

export class McpUsageError extends Error {
	readonly hint: string | undefined;

	constructor(message: string, hint?: string) {
		super(message);
		this.name = "McpUsageError";
		if (hint !== undefined) {
			this.hint = hint;
		}
	}
}

export const MCP_VERSION = packageJson.version;

export const HELP_TEXT = `nocket-mcp ${MCP_VERSION} — Nocket MCP sandbox server (stdio)

Usage:
  nocket-mcp [options]

Runs a stdio MCP server with one lazy Linux sandbox machine. Tools:
  sandbox_status      report config and machine state
  sandbox_boot        boot the machine (other tools boot it lazily too)
  sandbox_stop        stop the machine and release its storage lock
  sandbox_exec        run a shell command inside the guest
  sandbox_read_file   read a file from the guest (UTF-8 text, bounded)
  sandbox_write_file  write/create a file in the guest

Options:
  -t, --template <name>          @nocket/alpine (default) or @nocket/base; aliases: alpine, base
      --storage <name>           named persistent storage (default: ephemeral)
      --memory <MiB>             guest memory, 64–65536 (default 1024)
      --cpus <n>                 guest CPUs, 1–16 (default 1)
      --net <off|on>             network egress (default: off)
      --allow <host>             allow-listed host pattern (repeatable; implies --net on)
      --deny <host>              denied host pattern (repeatable; wins over --allow)
      --mount <guest=host>       mount a host directory in the guest (repeatable; read-write)
      --cache-dir <dir>          Nocket cache directory (default: NOCKET_CACHE_DIR or ~/.cache/nocket)
      --idle-timeout <seconds>   stop an idle machine after this long (default 900; 0 disables)
      --exec-timeout <seconds>   default command timeout (default 120)
      --max-exec-timeout <sec>   maximum timeoutMs a tool call may request (default 600)
      --max-output-bytes <bytes> per-stream output cap (default 1048576)
  -h, --help                     show this help
  -v, --version                  print the version

Security defaults:
  Network is OFF, storage is ephemeral and no host directories are mounted.
  Commands run inside the guest Linux machine; only explicit --mount paths expose
  host files (read-write). Use --allow/--deny for filtered egress, or --net on.

Example MCP client entry:
  {
    "mcpServers": {
      "nocket": {
        "command": "npx",
        "args": ["-y", "@nocket/mcp", "--storage", "work", "--allow", "dl-cdn.alpinelinux.org"]
      }
    }
  }

Pre-install the Alpine image once (optional, offline boot):
  nocket template install @nocket/alpine

Examples:
  nocket-mcp --template @nocket/base
  nocket-mcp --storage work --allow dl-cdn.alpinelinux.org
  nocket-mcp --mount /workspace=/path/to/project --net on
`;

interface RawOptions {
	template?: string;
	storage?: string;
	memory?: string;
	cpus?: string;
	net?: string;
	allow: string[];
	deny: string[];
	mounts: string[];
	cacheDir?: string;
	idleTimeout?: string;
	execTimeout?: string;
	maxExecTimeout?: string;
	maxOutputBytes?: string;
}

function nonEmpty(flag: string, value: string): string {
	if (value.length === 0) {
		throw new McpUsageError(`${flag} needs a value`, "Run 'nocket-mcp --help' for usage.");
	}
	return value;
}

function parseInteger(flag: string, raw: string, min: number, max: number): number {
	const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new McpUsageError(
			`${flag} must be an integer between ${min} and ${max} (got ${JSON.stringify(raw)})`,
			"Run 'nocket-mcp --help' for usage.",
		);
	}
	return value;
}

function parseStorage(raw: string): string {
	if (raw === "ephemeral") {
		return raw;
	}
	if (!STORAGE_NAME.test(raw)) {
		throw new McpUsageError(
			`--storage must be "ephemeral" or 1–64 letters, digits, dot, underscore or hyphen (got ${JSON.stringify(raw)})`,
			"Example: --storage work",
		);
	}
	return raw;
}

function normalizeGuestMountPath(raw: string, flag: string): string {
	if (!raw.startsWith("/") || raw.includes("\0")) {
		throw new McpUsageError(
			`${flag} guest path must be an absolute guest path (got ${JSON.stringify(raw)})`,
			"Example: --mount /workspace=/path/to/project",
		);
	}
	const parts: string[] = [];
	for (const part of raw.split("/")) {
		if (part === "" || part === ".") {
			continue;
		}
		if (part === "..") {
			throw new McpUsageError(
				`${flag} guest path must not contain ".." (got ${JSON.stringify(raw)})`,
				"Use a normalized absolute guest path such as /workspace.",
			);
		}
		parts.push(part);
	}
	if (parts.length === 0) {
		throw new McpUsageError(
			`${flag} cannot mount over the guest root "/"`,
			"Mount a subdirectory such as /workspace.",
		);
	}
	return `/${parts.join("/")}`;
}

function parseMount(raw: string, cwd: string, existing: readonly McpMount[]): McpMount {
	const equals = raw.indexOf("=");
	if (equals <= 0 || equals === raw.length - 1) {
		throw new McpUsageError(
			`--mount must be <guest>=<host> (got ${JSON.stringify(raw)})`,
			"Example: --mount /workspace=/path/to/project",
		);
	}
	const guest = normalizeGuestMountPath(raw.slice(0, equals), "--mount");
	const host = resolve(cwd, raw.slice(equals + 1));
	if (existing.some((mount) => mount.guest === guest)) {
		throw new McpUsageError(
			`duplicate --mount for guest path ${guest}`,
			"Each guest mount path may appear only once.",
		);
	}
	return { guest, host };
}

/** Parse MCP server command-line arguments into a validated config. */
export function parseMcpArgs(
	argv: readonly string[],
	options: { cwd?: string } = {},
): ParsedMcpArgs {
	const cwd = options.cwd ?? process.cwd();
	const raw: RawOptions = { allow: [], deny: [], mounts: [] };
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index] as string;
		if (token === "--help" || token === "-h") {
			return { kind: "help" };
		}
		if (token === "--version" || token === "-v") {
			return { kind: "version" };
		}
		if (!token.startsWith("-")) {
			throw new McpUsageError(
				`unexpected argument: ${token}`,
				"nocket-mcp runs a stdio MCP server and takes options only; see --help.",
			);
		}
		const equals = token.indexOf("=");
		const name = token.startsWith("--") && equals >= 0 ? token.slice(0, equals) : token;
		const inline = token.startsWith("--") && equals >= 0 ? token.slice(equals + 1) : undefined;
		const takeValue = (): string => {
			if (inline !== undefined) {
				return nonEmpty(name, inline);
			}
			const next = argv[index + 1];
			if (next === undefined) {
				throw new McpUsageError(`${name} needs a value`, "Run 'nocket-mcp --help' for usage.");
			}
			index++;
			return nonEmpty(name, next);
		};
		switch (name) {
			case "--template":
			case "-t":
				raw.template = takeValue();
				break;
			case "--storage":
				raw.storage = takeValue();
				break;
			case "--memory":
				raw.memory = takeValue();
				break;
			case "--cpus":
				raw.cpus = takeValue();
				break;
			case "--net":
				raw.net = takeValue();
				break;
			case "--allow":
				raw.allow.push(takeValue());
				break;
			case "--deny":
				raw.deny.push(takeValue());
				break;
			case "--mount":
				raw.mounts.push(takeValue());
				break;
			case "--cache-dir":
				raw.cacheDir = takeValue();
				break;
			case "--idle-timeout":
				raw.idleTimeout = takeValue();
				break;
			case "--exec-timeout":
				raw.execTimeout = takeValue();
				break;
			case "--max-exec-timeout":
				raw.maxExecTimeout = takeValue();
				break;
			case "--max-output-bytes":
				raw.maxOutputBytes = takeValue();
				break;
			default:
				throw new McpUsageError(
					`unknown option: ${name}`,
					"Run 'nocket-mcp --help' to list options.",
				);
		}
	}

	let template: OfficialTemplateName = "@nocket/alpine";
	if (raw.template !== undefined) {
		const parsed = officialTemplate(raw.template);
		if (parsed === undefined) {
			throw new McpUsageError(
				`unknown template: ${JSON.stringify(raw.template)}`,
				"Official templates: @nocket/base, @nocket/alpine (aliases: base, alpine).",
			);
		}
		template = parsed.name;
	}
	const storage = raw.storage !== undefined ? parseStorage(raw.storage) : "ephemeral";
	const memoryMiB =
		raw.memory !== undefined
			? parseInteger("--memory", raw.memory, MEMORY_RANGE.min, MEMORY_RANGE.max)
			: 1024;
	const cpus =
		raw.cpus !== undefined ? parseInteger("--cpus", raw.cpus, CPU_RANGE.min, CPU_RANGE.max) : 1;
	let network: "off" | "on" = "off";
	if (raw.net !== undefined) {
		if (raw.net !== "off" && raw.net !== "on") {
			throw new McpUsageError(
				`--net must be "off" or "on" (got ${JSON.stringify(raw.net)})`,
				"Use --net off (default) or --net on.",
			);
		}
		network = raw.net;
	}
	if (network === "off" && (raw.allow.length > 0 || raw.deny.length > 0)) {
		if (raw.net === "off") {
			throw new McpUsageError(
				"--net off cannot be combined with --allow or --deny",
				"Pass --net on with --allow/--deny, or omit --allow/--deny to keep the network off.",
			);
		}
		network = "on";
	}
	const mounts: McpMount[] = [];
	for (const mountRaw of raw.mounts) {
		mounts.push(parseMount(mountRaw, cwd, mounts));
	}
	const cacheDir = raw.cacheDir !== undefined ? resolve(cwd, raw.cacheDir) : undefined;
	const idleTimeoutMs =
		raw.idleTimeout !== undefined
			? parseInteger("--idle-timeout", raw.idleTimeout, 0, 86_400) * 1000
			: 900_000;
	const execTimeoutMs =
		(raw.execTimeout !== undefined
			? parseInteger("--exec-timeout", raw.execTimeout, 1, 86_400)
			: 120) * 1000;
	const maxExecTimeoutMs =
		raw.maxExecTimeout !== undefined
			? parseInteger("--max-exec-timeout", raw.maxExecTimeout, 1, 86_400) * 1000
			: Math.max(600_000, execTimeoutMs);
	if (maxExecTimeoutMs < execTimeoutMs) {
		throw new McpUsageError(
			`--max-exec-timeout (${maxExecTimeoutMs / 1000}s) must be at least --exec-timeout (${execTimeoutMs / 1000}s)`,
			"Raise --max-exec-timeout or lower --exec-timeout.",
		);
	}
	const maxOutputBytes =
		raw.maxOutputBytes !== undefined
			? parseInteger("--max-output-bytes", raw.maxOutputBytes, 1, MAX_OUTPUT_LIMIT)
			: 1_048_576;
	return {
		kind: "run",
		config: {
			template,
			storage,
			memoryMiB,
			cpus,
			network,
			allow: raw.allow,
			deny: raw.deny,
			mounts,
			...(cacheDir !== undefined ? { cacheDir } : {}),
			idleTimeoutMs,
			execTimeoutMs,
			maxExecTimeoutMs,
			maxOutputBytes,
		},
	};
}
