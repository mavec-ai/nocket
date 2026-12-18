/**
 * Terminal output for the CLI: banner, progress, errors, JSON and template
 * lists. Pure formatting functions so the output can be tested without a TTY.
 */

import {
	isMachineError,
	type MachineInfo,
	type ProgressEvent,
	type ProgressStage,
} from "@nocket/node";
import type { StorageInfo } from "@nocket/node/runtime";

export interface ColorEnv {
	isTTY?: boolean;
	env?: NodeJS.ProcessEnv;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences start with ESC (U+001B)
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

export function colorEnabled(target: ColorEnv): boolean {
	if (target.isTTY !== true) {
		return false;
	}
	const env = target.env ?? process.env;
	if (Object.hasOwn(env, "NO_COLOR")) {
		return false;
	}
	if (env.TERM === "dumb") {
		return false;
	}
	return true;
}

function paint(code: number, text: string, color: boolean): string {
	return color ? `\u001b[${code}m${text}\u001b[0m` : text;
}

const bold = (text: string, color: boolean) => paint(1, text, color);
const dim = (text: string, color: boolean) => paint(2, text, color);
const red = (text: string, color: boolean) => paint(31, text, color);
const green = (text: string, color: boolean) => paint(32, text, color);
const yellow = (text: string, color: boolean) => paint(33, text, color);
const cyan = (text: string, color: boolean) => paint(36, text, color);

export function formatDuration(ms: number): string {
	if (ms < 1000) {
		return `${Math.round(ms)} ms`;
	}
	return `${(ms / 1000).toFixed(1)} s`;
}

export interface BannerOptions {
	elapsedMs: number;
	color: boolean;
}

/** Two-line banner: machine facts, then readiness and the quit/persistence hints. */
export function formatBanner(info: MachineInfo, options: BannerOptions): string {
	const { color } = options;
	const sep = dim(" · ", color);
	const cpus = `${info.cpus} CPU${info.cpus === 1 ? "" : "s"}`;
	const storage = info.storage === "ephemeral" ? "ephemeral" : `storage: ${info.storage}`;
	const line1 = [
		bold(`nocket ${info.version}`, color),
		info.template,
		`${info.memoryMiB} MiB`,
		cpus,
		info.storage === "ephemeral" ? dim(storage, color) : storage,
	].join(sep);
	const readiness = green(`ready in ${formatDuration(options.elapsedMs)}`, color);
	const hint =
		info.storage === "ephemeral"
			? dim("changes are discarded on exit (--storage <name> keeps changes)", color)
			: dim(`changes are kept in storage "${info.storage}"`, color);
	const line2 = [readiness, `Ctrl-] to quit`, hint].join(sep);
	return `${line1}\n${line2}\n`;
}

export interface ErrorOptions {
	color: boolean;
	debug?: boolean;
}

/** Human-readable error block (with hint, and a stack when debug is on). */
export function renderError(error: unknown, options: ErrorOptions): string {
	const { color } = options;
	const label = red("error:", color);
	if (isMachineError(error)) {
		const lines = [`${label} ${error.message}`];
		if (error.hint !== undefined) {
			lines.push(`${dim("hint:", color)} ${error.hint}`);
		}
		if (options.debug === true && error.cause instanceof Error && error.cause.stack !== undefined) {
			lines.push(dim(error.cause.stack, color));
		}
		return `${lines.join("\n")}\n`;
	}
	if (error instanceof Error) {
		const lines = [`${label} unexpected error: ${error.message}`];
		if (options.debug === true && error.stack !== undefined) {
			lines.push(dim(error.stack, color));
		} else {
			lines.push(dim("(set NOCKET_DEBUG=1 to see the stack trace)", color));
		}
		return `${lines.join("\n")}\n`;
	}
	return `${label} unexpected error: ${String(error)}\n`;
}

export interface JsonResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal: number | null;
}

/** One JSON line with the four exec result fields. */
export function formatJsonResult(result: JsonResult): string {
	return `${JSON.stringify({
		stdout: result.stdout,
		stderr: result.stderr,
		exitCode: result.exitCode,
		signal: result.signal,
	})}\n`;
}

export interface TemplateListEntry {
	name: string;
	description: string;
	/** Short state, e.g. "built-in", "installed" or "not installed". */
	status: string;
}

export function formatTemplateList(
	entries: readonly TemplateListEntry[],
	options: { color: boolean },
): string {
	const nameWidth = entries.reduce((max, entry) => Math.max(max, entry.name.length), 0);
	const statusWidth = entries.reduce((max, entry) => Math.max(max, entry.status.length), 0);
	return entries
		.map(
			(entry) =>
				`${cyan(entry.name.padEnd(nameWidth), options.color)}  ${entry.status.padEnd(statusWidth)}  ${entry.description}`,
		)
		.join("\n")
		.concat("\n");
}

/** Human-readable byte size (1024-based, short). */
export function formatBytes(bytes: number | undefined): string {
	if (bytes === undefined) {
		return "—";
	}
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	const units = ["KiB", "MiB", "GiB", "TiB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	const digits = value >= 10 ? 0 : 1;
	return `${value.toFixed(digits)} ${units[unit] ?? "TiB"}`;
}

export function formatStorageList(
	entries: readonly StorageInfo[],
	options: { color: boolean },
): string {
	if (entries.length === 0) {
		return "no storages\n";
	}
	const rawRows = entries.map((entry) => ({
		entry,
		name: entry.name,
		template: entry.template ?? "—",
		created: entry.createdAt !== undefined ? entry.createdAt.slice(0, 10) : "—",
		used: formatBytes(entry.allocatedBytes ?? entry.sizeBytes),
		status:
			entry.status === "in-use" && entry.pid !== undefined
				? `in use (pid ${entry.pid})`
				: entry.status,
	}));
	const widths = {
		name: Math.max("NAME".length, ...rawRows.map((row) => row.name.length)),
		template: Math.max("TEMPLATE".length, ...rawRows.map((row) => row.template.length)),
		created: Math.max("CREATED".length, ...rawRows.map((row) => row.created.length)),
		used: Math.max("USED".length, ...rawRows.map((row) => row.used.length)),
	};
	const lines = [
		[
			bold("NAME".padEnd(widths.name), options.color),
			bold("TEMPLATE".padEnd(widths.template), options.color),
			bold("CREATED".padEnd(widths.created), options.color),
			bold("USED".padEnd(widths.used), options.color),
			bold("STATUS", options.color),
		].join("  "),
	];
	for (const row of rawRows) {
		const styledStatus =
			row.entry.status === "ready"
				? green(row.status, options.color)
				: row.entry.status === "in-use"
					? yellow(row.status, options.color)
					: red(row.status, options.color);
		let line = [
			cyan(row.name.padEnd(widths.name), options.color),
			row.template.padEnd(widths.template),
			row.created.padEnd(widths.created),
			row.used.padEnd(widths.used),
			styledStatus,
		].join("  ");
		if (
			row.entry.detail !== undefined &&
			row.entry.status !== "ready" &&
			row.entry.status !== "in-use"
		) {
			line += `  ${dim(row.entry.detail, options.color)}`;
		}
		lines.push(line);
	}
	return `${lines.join("\n")}\n`;
}

export interface ProgressStream {
	write(chunk: string): unknown;
	isTTY?: boolean;
}

export interface ProgressPrinterOptions {
	enabled: boolean;
	color: boolean;
}

/** A single rewritten progress line on stderr while a machine boots. */
export class ProgressPrinter {
	#stream: ProgressStream;
	#enabled: boolean;
	#color: boolean;
	#active = false;
	#width = 0;

	constructor(stream: ProgressStream, options: ProgressPrinterOptions) {
		this.#stream = stream;
		this.#enabled = options.enabled && stream.isTTY === true;
		this.#color = options.color;
	}

	get active(): boolean {
		return this.#active;
	}

	#message(event: ProgressEvent): string | undefined {
		switch (event.stage) {
			case "support":
				return "checking engine";
			case "template":
				return event.detail === undefined ? "preparing template" : `preparing ${event.detail}`;
			case "download":
				return event.detail === undefined
					? "downloading alpine"
					: `downloading alpine ${dim(event.detail, this.#color)}`;
			case "boot":
				return event.detail === undefined ? "booting" : `booting ${event.detail}`;
			case "ready":
				return undefined;
		}
	}

	#clearLine(): void {
		if (!this.#enabled) {
			return;
		}
		if (this.#color) {
			this.#stream.write("\r\u001b[2K");
		} else if (this.#width > 0) {
			// NO_COLOR: no escape sequences, just carriage return and spaces.
			this.#stream.write(`\r${" ".repeat(this.#width)}\r`);
		}
		this.#width = 0;
	}

	#paintLine(message: string): void {
		if (this.#color) {
			this.#stream.write(`\r\u001b[2K${dim("…", true)} ${message}`);
		} else {
			const plain = `… ${message}`;
			const padding = Math.max(0, this.#width - plain.length);
			this.#stream.write(`\r${plain}${" ".repeat(padding)}`);
			this.#width = plain.length;
		}
		this.#active = true;
	}

	update(event: ProgressEvent): void {
		if (!this.#enabled || event.stage === "ready") {
			return;
		}
		const message = this.#message(event);
		if (message !== undefined) {
			this.#paintLine(message);
		}
	}

	clear(): void {
		if (this.#enabled && this.#active) {
			this.#clearLine();
		}
		this.#active = false;
	}

	/** Clear the progress line and print the machine banner. */
	finish(info: MachineInfo, elapsedMs: number): void {
		if (!this.#enabled) {
			return;
		}
		if (this.#active) {
			this.#clearLine();
			this.#active = false;
		}
		this.#stream.write(formatBanner(info, { elapsedMs, color: this.#color }));
	}
}

export type { ProgressStage };
