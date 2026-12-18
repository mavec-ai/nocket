#!/usr/bin/env node
/**
 * The `vmly` command line interface: interactive shell, one-shot `run`,
 * template utilities. All runtime logic lives in the SDK; this file only
 * parses flags, prints friendly output and wires terminal signals.
 */

import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	BootOptions,
	Endpoint,
	ExecResult,
	Machine as MachineInstance,
	TemplateRef,
	Terminal,
} from "@vmly/core";
import { BUILTIN_TEMPLATES, MachineError } from "@vmly/core";
import { nodeFs } from "unkernel/node";
import packageJson from "../package.json" with { type: "json" };
import { type GlobalFlags, HELP_TEXT, parseArgs, UsageError } from "./args.ts";
import { Machine } from "./index.ts";
import {
	colorEnabled,
	formatJsonResult,
	formatTemplateList,
	ProgressPrinter,
	renderError,
} from "./ui.ts";

export interface CliStreams {
	stdout: NodeJS.WriteStream;
	stderr: NodeJS.WriteStream;
	stdin: NodeJS.ReadStream;
	env: NodeJS.ProcessEnv;
	cwd: string;
	signals: boolean;
	debug: boolean;
}

function defaultStreams(): CliStreams {
	return {
		stdout: process.stdout,
		stderr: process.stderr,
		stdin: process.stdin,
		env: process.env,
		cwd: process.cwd(),
		signals: true,
		debug: process.env.VMLY_DEBUG === "1",
	};
}

function exitCodeFor(error: unknown): number {
	if (error instanceof MachineError) {
		if (error.code === "E_TIMEOUT") {
			return 124;
		}
		if (error.code === "E_ABORTED") {
			return 130;
		}
	}
	return 1;
}

function writeUsageError(streams: CliStreams, color: boolean, error: UsageError): number {
	const wrapped = new MachineError(
		"E_OPTION",
		error.message,
		error.hint === undefined ? {} : { hint: error.hint },
	);
	streams.stderr.write(renderError(wrapped, { color }));
	return 2;
}

function trapSignals(
	handler: (signal: NodeJS.Signals) => void,
	signals: NodeJS.Signals[],
): () => void {
	const listeners = signals.map((signal) => {
		const listener = (): void => {
			handler(signal);
		};
		process.once(signal, listener);
		return { signal, listener };
	});
	return () => {
		for (const { signal, listener } of listeners) {
			process.off(signal, listener);
		}
	};
}

const SIGNAL_NUMBERS: Partial<Record<NodeJS.Signals, number>> = {
	SIGHUP: 1,
	SIGINT: 2,
	SIGTERM: 15,
};

function signalExitCode(signal: NodeJS.Signals): number {
	return 128 + (SIGNAL_NUMBERS[signal] ?? 0);
}

interface PreparedBoot {
	options: BootOptions;
	workdir: string;
}

async function prepareWorkdir(
	flags: GlobalFlags,
	streams: CliStreams,
	color: boolean,
	useWorkdir: boolean,
): Promise<{ ok: true; dir: string } | { ok: false; code: number }> {
	const dir = resolve(streams.cwd, flags.workdir ?? ".");
	if (!useWorkdir) {
		return { ok: true, dir };
	}
	let isDirectory = false;
	try {
		isDirectory = (await stat(dir)).isDirectory();
	} catch {
		isDirectory = false;
	}
	if (!isDirectory) {
		return {
			ok: false,
			code: writeUsageError(
				streams,
				color,
				new UsageError(
					`--workdir is not a directory: ${dir}`,
					"Pass an existing host folder to mount at /work.",
				),
			),
		};
	}
	return { ok: true, dir };
}

function buildBootOptions(
	flags: GlobalFlags,
	workdir: string | undefined,
	onProgress: BootOptions["onProgress"],
	signal: AbortSignal | undefined,
): BootOptions {
	const options: BootOptions = {
		template: (flags.template ?? "base") as TemplateRef,
		storage: flags.storage !== undefined ? { name: flags.storage } : "ephemeral",
		net: flags.noNet === true ? "off" : "auto",
	};
	if (flags.memory !== undefined) {
		options.memoryMiB = flags.memory;
	}
	if (flags.cpus !== undefined) {
		options.cpus = flags.cpus;
	}
	if (workdir !== undefined) {
		options.mounts = { "/work": nodeFs(workdir) };
	}
	if (onProgress !== undefined) {
		options.onProgress = onProgress;
	}
	if (signal !== undefined) {
		options.signal = signal;
	}
	return options;
}

async function bootMachine(
	prepared: PreparedBoot,
	streams: CliStreams,
	color: boolean,
	printer: ProgressPrinter,
	enableSignals: boolean,
): Promise<{ ok: true; vm: MachineInstance; elapsedMs: number } | { ok: false; code: number }> {
	const controller = new AbortController();
	let interrupted: NodeJS.Signals | undefined;
	const untrap =
		enableSignals && streams.signals
			? trapSignals(
					(signal) => {
						interrupted = signal;
						controller.abort();
					},
					["SIGINT", "SIGTERM"],
				)
			: undefined;
	const started = performance.now();
	try {
		const vm = await Machine.boot({ ...prepared.options, signal: controller.signal });
		const elapsedMs = performance.now() - started;
		untrap?.();
		return { ok: true, vm, elapsedMs };
	} catch (error) {
		untrap?.();
		printer.clear();
		if (interrupted !== undefined) {
			streams.stderr.write(renderError(new MachineError("E_ABORTED", "interrupted"), { color }));
			return { ok: false, code: signalExitCode(interrupted) };
		}
		streams.stderr.write(renderError(error, { color, debug: streams.debug }));
		return { ok: false, code: exitCodeFor(error) };
	}
}

async function runOneShot(
	vm: MachineInstance,
	command: string,
	flags: GlobalFlags,
	streams: CliStreams,
	color: boolean,
): Promise<number> {
	let result: ExecResult;
	try {
		result = await vm.exec(command);
	} catch (error) {
		streams.stderr.write(renderError(error, { color, debug: streams.debug }));
		return exitCodeFor(error);
	}
	if (flags.json) {
		streams.stdout.write(formatJsonResult(result));
	} else {
		if (result.stdout.length > 0) {
			streams.stdout.write(result.stdout);
		}
		if (result.stderr.length > 0) {
			streams.stderr.write(result.stderr);
		}
	}
	if (result.exitCode !== null) {
		return result.exitCode;
	}
	if (result.signal !== null) {
		return 128 + result.signal;
	}
	return 1;
}

async function runShell(
	vm: MachineInstance,
	flags: GlobalFlags,
	streams: CliStreams,
	color: boolean,
): Promise<number> {
	const { stdout, stderr, stdin } = streams;
	const endpoints: Endpoint[] = [];
	try {
		for (const port of flags.ports) {
			const endpoint = await vm.expose(port);
			endpoints.push(endpoint);
			const target =
				endpoint.url !== undefined
					? `${endpoint.url}  →  guest:${port}`
					: `guest:${port} (fetch only)`;
			stderr.write(`  ${target}\n`);
		}
	} catch (error) {
		stderr.write(renderError(error, { color, debug: streams.debug }));
		return exitCodeFor(error);
	}

	const terminalSize = (): { cols: number; rows: number } => ({
		cols: typeof stdout.columns === "number" && stdout.columns > 0 ? stdout.columns : 80,
		rows: typeof stdout.rows === "number" && stdout.rows > 0 ? stdout.rows : 24,
	});
	let term: Terminal;
	try {
		term = await vm.shell({ ...terminalSize(), cwd: "/work" });
	} catch (error) {
		stderr.write(renderError(error, { color, debug: streams.debug }));
		return exitCodeFor(error);
	}

	let interrupted: NodeJS.Signals | undefined;
	let resolveQuit!: () => void;
	const quitRequested = new Promise<void>((resolve) => {
		resolveQuit = resolve;
	});

	const reader = term.output.getReader();
	const pump = (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				if (!stdout.write(value)) {
					await new Promise<void>((resolveDrain) => {
						stdout.once("drain", resolveDrain);
					});
				}
			}
		} catch {
			// The stream closes when the machine stops.
		}
	})();

	const onData = (chunk: Buffer): void => {
		if (chunk.includes(0x1d)) {
			resolveQuit();
			return;
		}
		void term.write(new Uint8Array(chunk)).catch(() => {});
	};
	const onResize = (): void => {
		const size = terminalSize();
		term.resize(size.cols, size.rows);
	};
	const untrap = streams.signals
		? trapSignals(
				(signal) => {
					interrupted = signal;
					resolveQuit();
				},
				["SIGHUP", "SIGTERM"],
			)
		: undefined;

	stdin.setRawMode?.(true);
	stdin.resume();
	stdin.on("data", onData);
	stdout.on("resize", onResize);

	const cleanup = (): void => {
		untrap?.();
		stdin.off("data", onData);
		stdout.off("resize", onResize);
		try {
			stdin.setRawMode?.(false);
		} catch {
			// Not a TTY anymore.
		}
		stdin.pause();
	};

	type TerminalOutcome =
		{ kind: "quit" } | { kind: "exit"; exitCode: number } | { kind: "error"; error: unknown };

	const terminalOutcome: Promise<TerminalOutcome> = term.exited.then(
		(status) => ({ kind: "exit" as const, exitCode: status.exitCode ?? 0 }),
		(error: unknown) => ({ kind: "error" as const, error }),
	);
	const outcome: TerminalOutcome = await Promise.race([
		quitRequested.then(() => ({ kind: "quit" as const })),
		terminalOutcome,
	]);
	cleanup();

	if (outcome.kind === "error") {
		stderr.write(renderError(outcome.error, { color, debug: streams.debug }));
		return exitCodeFor(outcome.error);
	}
	if (outcome.kind === "exit") {
		return outcome.exitCode;
	}
	// Ctrl-] or a signal: stop the machine, let the output drain, end the line.
	for (const endpoint of endpoints) {
		void endpoint.close().catch(() => {});
	}
	await Promise.race([pump, new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 500))]);
	stdout.write("\n");
	if (interrupted !== undefined) {
		return signalExitCode(interrupted);
	}
	return 0;
}

/** Run the CLI with `argv` (without node/script). Returns the process exit code. */
export async function main(argv: string[], overrides: Partial<CliStreams> = {}): Promise<number> {
	const defaults = defaultStreams();
	const streams: CliStreams = { ...defaults, ...overrides };
	const colorOut = colorEnabled({ isTTY: streams.stdout.isTTY, env: streams.env });
	const colorErr = colorEnabled({ isTTY: streams.stderr.isTTY, env: streams.env });

	let command: ReturnType<typeof parseArgs>;
	try {
		command = parseArgs(argv);
	} catch (error) {
		if (error instanceof UsageError) {
			return writeUsageError(streams, colorErr, error);
		}
		throw error;
	}

	if (command.kind === "help") {
		streams.stdout.write(HELP_TEXT);
		return 0;
	}
	if (command.kind === "version") {
		streams.stdout.write(`${packageJson.version}\n`);
		return 0;
	}
	if (command.kind === "template-list") {
		streams.stdout.write(
			formatTemplateList(
				BUILTIN_TEMPLATES.map((recipe) => ({ name: recipe.name, description: recipe.description })),
				{ color: colorOut },
			),
		);
		return 0;
	}

	const flags = command.flags;

	if (command.kind === "shell" && (streams.stdin.isTTY !== true || streams.stdout.isTTY !== true)) {
		return writeUsageError(
			streams,
			colorErr,
			new UsageError(
				"the interactive shell needs a TTY",
				'Use: vmly run "<command>" for scripted use.',
			),
		);
	}

	const useWorkdir = command.kind === "run" || command.kind === "shell";
	const workdir = await prepareWorkdir(flags, streams, colorErr, useWorkdir);
	if (!workdir.ok) {
		return workdir.code;
	}

	const progressEnabled =
		streams.stderr.isTTY === true && flags.quiet !== true && flags.json !== true;
	const printer = new ProgressPrinter(streams.stderr, {
		enabled: progressEnabled,
		color: colorErr,
	});
	const templateName =
		command.kind === "template-build" ? command.name : (flags.template ?? "base");
	const bootFlags: GlobalFlags =
		command.kind === "template-build"
			? { ports: [], json: flags.json, quiet: flags.quiet, template: templateName }
			: flags;
	const prepared: PreparedBoot = {
		options: buildBootOptions(
			bootFlags,
			useWorkdir ? workdir.dir : undefined,
			(event) => printer.update(event),
			undefined,
		),
		workdir: workdir.dir,
	};

	const booted = await bootMachine(prepared, streams, colorErr, printer, true);
	if (!booted.ok) {
		return booted.code;
	}
	const { vm, elapsedMs } = booted;

	try {
		if (command.kind === "template-build") {
			printer.finish(vm.info, elapsedMs);
			streams.stdout.write(`template ${command.name} ready\n`);
			await vm.stop();
			return 0;
		}
		if (command.kind === "run") {
			if (flags.json) {
				printer.clear();
			} else {
				printer.finish(vm.info, elapsedMs);
			}
			try {
				return await runOneShot(vm, command.command, flags, streams, colorErr);
			} finally {
				await vm.stop();
			}
		}
		// Interactive shell.
		printer.finish(vm.info, elapsedMs);
		try {
			return await runShell(vm, flags, streams, colorErr);
		} finally {
			await vm.stop();
		}
	} catch (error) {
		streams.stderr.write(renderError(error, { color: colorErr, debug: streams.debug }));
		return exitCodeFor(error);
	}
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (entry === undefined) {
		return false;
	}
	try {
		return import.meta.url === pathToFileURL(realpathSync(entry)).href;
	} catch {
		return false;
	}
}

if (isMainModule()) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error: unknown) => {
			process.stderr.write(renderError(error, { color: false, debug: true }));
			process.exitCode = 1;
		},
	);
}
