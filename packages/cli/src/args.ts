/**
 * Command-line argument parsing for `nocket`. Pure and testable: no process
 * access, only argv in and a Command or UsageError out.
 */

import { OFFICIAL_TEMPLATES, type OfficialTemplateName, officialTemplate } from "@nocket/node";

export interface GlobalFlags {
	template?: string;
	memory?: number;
	cpus?: number;
	storage?: string;
	workdir?: string;
	ephemeral?: boolean;
	noNet?: boolean;
	allow?: string[];
	deny?: string[];
	ports: number[];
	json: boolean;
	quiet: boolean;
}

export type Command =
	| { kind: "help" }
	| { kind: "version" }
	| { kind: "shell"; flags: GlobalFlags }
	| { kind: "run"; command: string; flags: GlobalFlags }
	| { kind: "template-list"; flags: GlobalFlags }
	| { kind: "template-install"; name: OfficialTemplateName; flags: GlobalFlags }
	| { kind: "template-remove"; name: OfficialTemplateName; flags: GlobalFlags }
	| { kind: "storage-list"; flags: GlobalFlags }
	| { kind: "storage-remove"; name: string; flags: GlobalFlags }
	| { kind: "storage-export"; name: string; output?: string; flags: GlobalFlags }
	| {
			kind: "storage-import";
			file: string;
			name?: string;
			force: boolean;
			flags: GlobalFlags;
	  };

export class UsageError extends Error {
	readonly hint: string | undefined;

	constructor(message: string, hint?: string) {
		super(message);
		this.name = "UsageError";
		if (hint !== undefined) {
			this.hint = hint;
		}
	}
}

const MEMORY_RANGE = { min: 64, max: 65536 };
const CPU_RANGE = { min: 1, max: 16 };
const STORAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const BUILTINS = OFFICIAL_TEMPLATES.map((template) => template.name).join(", ");

export const HELP_TEXT = `nocket — a portable Linux machine in WebAssembly

Usage:
  nocket [options]                       interactive Linux shell (Ctrl-] to quit)
  nocket run [options] "<command>"       run one command, stream its output, exit with its code
  nocket template list                   list official templates and install status
  nocket template install <name>         download what a template needs (the alpine image)
  nocket template remove <name>          remove downloaded template artifacts
  nocket storage list [--json]           list named storages and their status
  nocket storage remove <name>           delete a named storage (refused while in use)
  nocket storage export <name> [file]    export a storage to a .nocket archive (default <name>.nocket)
  nocket storage import <file> [--name <name>] [--force]
                                         import a storage archive (refuses existing unless --force)
  nocket --help | --version

Templates:
  @nocket/base (alias: base)             base shell, built in (default)
  @nocket/alpine (alias: alpine)         Alpine Linux 3.24 with apk
  Install packages inside the machine, for example:
    /etc/kw-apk-enable                 add Alpine's community repository (npm, ffmpeg, …)
    sudo apk add python3 nodejs npm    or: sudo apk add ffmpeg

Options:
  -t, --template <name>   @nocket/base (default) or @nocket/alpine; aliases: base, alpine
      --memory <MiB>      guest memory, 64–65536 (default 512)
      --cpus <n>          guest CPUs, 1–16 (default 1)
      --storage <name>    keep changes in a named persistent disk (resumes its template)
      --ephemeral         force ephemeral storage (default)
      --workdir <dir>     host folder mounted at /work (default: current directory)
      --no-net            boot without network access
      --allow <host>      only allow these hosts (repeatable; implies filtered network)
      --deny <host>       refuse these hosts (repeatable; wins over --allow)
      --port <port>       expose a guest TCP port on 127.0.0.1 (interactive shell, repeatable)
      --json              machine-readable output (nocket run and nocket storage commands)
      --name <name>       target storage name for "nocket storage import"
      --force             replace an existing storage with "nocket storage import"
  -q, --quiet             hide banner and progress
  -h, --help              show this help
  -v, --version           print the version

Notes:
  The working directory is mounted at /work and commands start there.
  Runs are ephemeral unless --storage <name> is given. A storage belongs to one
  template base; --storage <name> without --template resumes the stored template.
  On Node the network is ON by default; use --no-net or --allow/--deny to restrict
  egress. --allow is a fail-closed allow list; deny-only rules are not a complete
  egress boundary.
  @nocket/alpine is downloaded on first use (or with: nocket template install @nocket/alpine).

Examples:
  nocket run "uname -a"
  nocket run --template @nocket/alpine "cat /etc/os-release | head -1"
  nocket template install @nocket/alpine && nocket --template alpine --storage work
  nocket storage list
  nocket storage export work work.nocket
  nocket storage import work.nocket --name restored
`;

interface RawFlags {
	template?: string;
	memory?: string;
	cpus?: string;
	storage?: string;
	workdir?: string;
	ephemeral?: boolean;
	noNet?: boolean;
	allow: string[];
	deny: string[];
	ports: number[];
	json: boolean;
	quiet: boolean;
	name?: string;
	force?: boolean;
}

function nonEmpty(flag: string, value: string): string {
	if (value.length === 0) {
		throw new UsageError(`${flag} needs a value`, "Run 'nocket --help' for usage.");
	}
	return value;
}

function parseMemory(raw: string): number {
	const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	if (!Number.isInteger(value) || value < MEMORY_RANGE.min || value > MEMORY_RANGE.max) {
		throw new UsageError(
			`--memory must be an integer between ${MEMORY_RANGE.min} and ${MEMORY_RANGE.max} (got ${JSON.stringify(raw)})`,
			"Example: --memory 1024",
		);
	}
	return value;
}

function parseCpus(raw: string): number {
	const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	if (!Number.isInteger(value) || value < CPU_RANGE.min || value > CPU_RANGE.max) {
		throw new UsageError(
			`--cpus must be an integer between ${CPU_RANGE.min} and ${CPU_RANGE.max} (got ${JSON.stringify(raw)})`,
			"Example: --cpus 2",
		);
	}
	return value;
}

function parsePort(raw: string): number {
	const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
	if (!Number.isInteger(value) || value < 1 || value > 65535) {
		throw new UsageError(
			`--port must be an integer between 1 and 65535 (got ${JSON.stringify(raw)})`,
			"Example: --port 3000",
		);
	}
	return value;
}

function parseStorage(raw: string): string {
	if (!STORAGE_NAME.test(raw)) {
		throw new UsageError(
			`--storage must be 1–64 letters, digits, dot, underscore or hyphen (got ${JSON.stringify(raw)})`,
			"Example: --storage work",
		);
	}
	return raw;
}

function parseStorageName(raw: string, usage: string): string {
	if (!STORAGE_NAME.test(raw)) {
		throw new UsageError(
			`invalid storage name: ${JSON.stringify(raw)}`,
			`Use 1–64 letters, digits, dot, underscore or hyphen. ${usage}`,
		);
	}
	return raw;
}

function buildFlags(raw: RawFlags): GlobalFlags {
	const flags: GlobalFlags = {
		ports: raw.ports,
		json: raw.json,
		quiet: raw.quiet,
	};
	if (raw.template !== undefined) {
		flags.template = raw.template;
	}
	if (raw.memory !== undefined) {
		flags.memory = parseMemory(raw.memory);
	}
	if (raw.cpus !== undefined) {
		flags.cpus = parseCpus(raw.cpus);
	}
	if (raw.storage !== undefined) {
		flags.storage = parseStorage(raw.storage);
	}
	if (raw.workdir !== undefined) {
		flags.workdir = raw.workdir;
	}
	if (raw.ephemeral === true) {
		flags.ephemeral = true;
	}
	if (raw.noNet === true) {
		flags.noNet = true;
	}
	if (raw.allow.length > 0) {
		flags.allow = raw.allow;
	}
	if (raw.deny.length > 0) {
		flags.deny = raw.deny;
	}
	return flags;
}

function assertOnlyAllowed(raw: RawFlags, allowed: Set<keyof RawFlags>, commandName: string): void {
	const provided: (keyof RawFlags)[] = [];
	if (raw.template !== undefined) provided.push("template");
	if (raw.memory !== undefined) provided.push("memory");
	if (raw.cpus !== undefined) provided.push("cpus");
	if (raw.storage !== undefined) provided.push("storage");
	if (raw.workdir !== undefined) provided.push("workdir");
	if (raw.ephemeral === true) provided.push("ephemeral");
	if (raw.noNet === true) provided.push("noNet");
	if (raw.allow.length > 0) provided.push("allow");
	if (raw.deny.length > 0) provided.push("deny");
	if (raw.ports.length > 0) provided.push("ports");
	if (raw.json) provided.push("json");
	if (raw.quiet) provided.push("quiet");
	if (raw.name !== undefined) provided.push("name");
	if (raw.force === true) provided.push("force");
	const flagName: Record<keyof RawFlags, string> = {
		template: "--template",
		memory: "--memory",
		cpus: "--cpus",
		storage: "--storage",
		workdir: "--workdir",
		ephemeral: "--ephemeral",
		noNet: "--no-net",
		allow: "--allow",
		deny: "--deny",
		ports: "--port",
		json: "--json",
		quiet: "--quiet",
		name: "--name",
		force: "--force",
	};
	for (const key of provided) {
		if (!allowed.has(key)) {
			throw new UsageError(
				`${flagName[key]} is not supported for ${commandName}`,
				"Run 'nocket --help' for usage.",
			);
		}
	}
}

function assertNoConflicts(raw: RawFlags): void {
	if (raw.storage !== undefined && raw.ephemeral === true) {
		throw new UsageError(
			"--storage and --ephemeral cannot be used together",
			"Pick one: --storage <name> keeps changes, --ephemeral discards them.",
		);
	}
	if (raw.noNet === true && (raw.allow.length > 0 || raw.deny.length > 0)) {
		throw new UsageError(
			"--no-net cannot be combined with --allow or --deny",
			"Pick --no-net, or allow/deny rules for a filtered network.",
		);
	}
	if (raw.name !== undefined) {
		throw new UsageError(
			'--name only works with "nocket storage import"',
			"Use: nocket storage import <file> --name <name>",
		);
	}
	if (raw.force === true) {
		throw new UsageError(
			'--force only works with "nocket storage import"',
			"Use: nocket storage import <file> --force",
		);
	}
}

export function parseArgs(argv: string[]): Command {
	const raw: RawFlags = { ports: [], allow: [], deny: [], json: false, quiet: false };
	const positionals: string[] = [];
	let flagsEnded = false;

	const nextValue = (index: number, flag: string): { value: string; nextIndex: number } => {
		const next = argv[index + 1];
		if (next === undefined) {
			throw new UsageError(`${flag} needs a value`, "Run 'nocket --help' for usage.");
		}
		return { value: next, nextIndex: index + 1 };
	};

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i] as string;
		if (flagsEnded) {
			positionals.push(token);
			continue;
		}
		if (token === "--") {
			flagsEnded = true;
			continue;
		}
		if (token === "--help" || token === "-h") {
			return { kind: "help" };
		}
		if (token === "--version" || token === "-v") {
			return { kind: "version" };
		}
		if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			const name = eq >= 0 ? token.slice(0, eq) : token;
			const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
			const takeValue = (): string => {
				if (inline !== undefined) {
					return inline;
				}
				const taken = nextValue(i, name);
				i = taken.nextIndex;
				return taken.value;
			};
			const rejectInline = (): void => {
				if (inline !== undefined) {
					throw new UsageError(`${name} does not take a value`, "Run 'nocket --help' for usage.");
				}
			};
			switch (name) {
				case "--template":
					raw.template = nonEmpty(name, takeValue());
					break;
				case "--memory":
					raw.memory = takeValue();
					break;
				case "--cpus":
					raw.cpus = takeValue();
					break;
				case "--storage":
					raw.storage = takeValue();
					break;
				case "--workdir":
					raw.workdir = nonEmpty(name, takeValue());
					break;
				case "--port":
					raw.ports.push(parsePort(takeValue()));
					break;
				case "--ephemeral":
					rejectInline();
					raw.ephemeral = true;
					break;
				case "--no-net":
					rejectInline();
					raw.noNet = true;
					break;
				case "--allow":
					raw.allow.push(nonEmpty(name, takeValue()));
					break;
				case "--deny":
					raw.deny.push(nonEmpty(name, takeValue()));
					break;
				case "--json":
					rejectInline();
					raw.json = true;
					break;
				case "--quiet":
					rejectInline();
					raw.quiet = true;
					break;
				case "--name":
					raw.name = nonEmpty(name, takeValue());
					break;
				case "--force":
					rejectInline();
					raw.force = true;
					break;
				default:
					throw new UsageError(`unknown option: ${name}`, "Run 'nocket --help' to list options.");
			}
			continue;
		}
		if (token.startsWith("-") && token.length > 1) {
			if (token === "-t") {
				const taken = nextValue(i, "-t");
				i = taken.nextIndex;
				raw.template = nonEmpty("-t/--template", taken.value);
			} else if (token === "-q") {
				raw.quiet = true;
			} else {
				throw new UsageError(`unknown option: ${token}`, "Run 'nocket --help' to list options.");
			}
			continue;
		}
		positionals.push(token);
	}

	const first = positionals[0];
	if (first === undefined || first === "shell") {
		if (first === "shell" && positionals.length > 1) {
			throw new UsageError(
				`unexpected argument: ${positionals[1]}`,
				'The interactive shell takes no command; use: nocket run "<command>".',
			);
		}
		assertNoConflicts(raw);
		if (raw.json) {
			throw new UsageError(
				'--json only works with "nocket run"',
				'Use: nocket run --json "<command>".',
			);
		}
		return { kind: "shell", flags: buildFlags(raw) };
	}

	if (first === "help") {
		return { kind: "help" };
	}

	if (first === "run") {
		const words = positionals.slice(1);
		const command = words.join(" ").trim();
		if (command.length === 0) {
			throw new UsageError("missing command", 'Example: nocket run "uname -a"');
		}
		assertNoConflicts(raw);
		if (raw.ports.length > 0) {
			throw new UsageError(
				"--port only works with the interactive shell",
				'Run "nocket --port 3000" (without run), or forward ports from your command.',
			);
		}
		return { kind: "run", command, flags: buildFlags(raw) };
	}

	if (first === "template") {
		const action = positionals[1];
		if (action === "list") {
			if (positionals.length > 2) {
				throw new UsageError(
					`unexpected argument: ${positionals[2]}`,
					"Usage: nocket template list",
				);
			}
			assertOnlyAllowed(raw, new Set(["quiet"]), '"nocket template list"');
			return { kind: "template-list", flags: buildFlags(raw) };
		}
		if (action === "install" || action === "remove") {
			const name = positionals[2];
			if (name === undefined) {
				throw new UsageError("missing template name", `Usage: nocket template ${action} <name>`);
			}
			const template = officialTemplate(name);
			if (template === undefined) {
				throw new UsageError(
					`unknown template: ${name}`,
					`Official templates: ${BUILTINS} (aliases: base, alpine).`,
				);
			}
			if (positionals.length > 3) {
				throw new UsageError(
					`unexpected argument: ${positionals[3]}`,
					`Usage: nocket template ${action} <name>`,
				);
			}
			assertOnlyAllowed(raw, new Set(["quiet"]), `"nocket template ${action}"`);
			return {
				kind: action === "install" ? "template-install" : "template-remove",
				name: template.name,
				flags: buildFlags(raw),
			};
		}
		throw new UsageError(
			action === undefined ? "missing template command" : `unknown template command: ${action}`,
			"Usage: nocket template list | install <name> | remove <name>",
		);
	}

	if (first === "storage") {
		const action = positionals[1];
		const usage =
			"Usage: nocket storage list | remove <name> | export <name> [file] | import <file> [--name <name>] [--force]";
		if (action === "list") {
			if (positionals.length > 2) {
				throw new UsageError(
					`unexpected argument: ${positionals[2]}`,
					"Usage: nocket storage list",
				);
			}
			assertOnlyAllowed(raw, new Set(["json", "quiet"]), '"nocket storage list"');
			return { kind: "storage-list", flags: buildFlags(raw) };
		}
		if (action === "remove") {
			const rawName = positionals[2];
			if (rawName === undefined) {
				throw new UsageError("missing storage name", "Usage: nocket storage remove <name>");
			}
			const name = parseStorageName(rawName, "Usage: nocket storage remove <name>");
			if (positionals.length > 3) {
				throw new UsageError(
					`unexpected argument: ${positionals[3]}`,
					"Usage: nocket storage remove <name>",
				);
			}
			assertOnlyAllowed(raw, new Set(["json", "quiet"]), '"nocket storage remove"');
			return { kind: "storage-remove", name, flags: buildFlags(raw) };
		}
		if (action === "export") {
			const rawName = positionals[2];
			if (rawName === undefined) {
				throw new UsageError("missing storage name", "Usage: nocket storage export <name> [file]");
			}
			const name = parseStorageName(rawName, "Usage: nocket storage export <name> [file]");
			if (positionals.length > 4) {
				throw new UsageError(
					`unexpected argument: ${positionals[4]}`,
					"Usage: nocket storage export <name> [file]",
				);
			}
			const output = positionals[3];
			if (output !== undefined && output.length === 0) {
				throw new UsageError(
					"output file must not be empty",
					"Usage: nocket storage export <name> [file]",
				);
			}
			assertOnlyAllowed(raw, new Set(["json", "quiet"]), '"nocket storage export"');
			return {
				kind: "storage-export",
				name,
				...(output !== undefined ? { output } : {}),
				flags: buildFlags(raw),
			};
		}
		if (action === "import") {
			const file = positionals[2];
			if (file === undefined) {
				throw new UsageError(
					"missing archive file",
					"Usage: nocket storage import <file> [--name <name>] [--force]",
				);
			}
			if (positionals.length > 3) {
				throw new UsageError(
					`unexpected argument: ${positionals[3]}`,
					"Usage: nocket storage import <file> [--name <name>] [--force]",
				);
			}
			assertOnlyAllowed(
				raw,
				new Set(["json", "quiet", "name", "force"]),
				'"nocket storage import"',
			);
			const targetName =
				raw.name !== undefined
					? parseStorageName(raw.name, "Usage: nocket storage import <file> --name <name>")
					: undefined;
			return {
				kind: "storage-import",
				file,
				...(targetName !== undefined ? { name: targetName } : {}),
				force: raw.force === true,
				flags: buildFlags(raw),
			};
		}
		throw new UsageError(
			action === undefined ? "missing storage command" : `unknown storage command: ${action}`,
			usage,
		);
	}

	throw new UsageError(
		`unknown command: ${first}`,
		"Available commands: run, template, storage, help. Run 'nocket --help' for usage.",
	);
}
