#!/usr/bin/env node
/**
 * The `nocket` command line interface: interactive shell, one-shot `run`,
 * template utilities. All runtime logic lives in the SDK; this file only
 * parses flags, prints friendly output and wires terminal signals.
 */

import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	BootOptions,
	Endpoint,
	ExecResult,
	ExitStatus,
	Machine as MachineInstance,
	Process,
	TemplateRef,
	Terminal,
} from "@nocket/node";
import { Machine, MachineError, nodeFs, OFFICIAL_TEMPLATES } from "@nocket/node";
import {
	createNodeRuntime,
	exportStorage,
	importStorage,
	listStorages,
	removeStorage,
} from "@nocket/node/runtime";
import packageJson from "../package.json" with { type: "json" };
import { type GlobalFlags, HELP_TEXT, parseArgs, UsageError } from "./args.ts";
import {
	colorEnabled,
	formatBytes,
	formatJsonResult,
	formatStorageList,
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
		debug: process.env.NOCKET_DEBUG === "1",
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
	let real = dir;
	try {
		isDirectory = (await stat(dir)).isDirectory();
		if (isDirectory) {
			// Resolve symlinks: nodeFs() mounts the resolved directory.
			real = await realpath(dir);
		}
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
	return { ok: true, dir: real };
}

function buildBootOptions(
	flags: GlobalFlags,
	workdir: string | undefined,
	onProgress: BootOptions["onProgress"],
	signal: AbortSignal | undefined,
): BootOptions {
	const options: BootOptions = {
		storage: flags.storage !== undefined ? { name: flags.storage } : "ephemeral",
		net: flags.noNet === true ? "off" : "auto",
	};
	if (flags.allow !== undefined || flags.deny !== undefined) {
		options.policy = {
			...(flags.allow !== undefined ? { allow: flags.allow } : {}),
			...(flags.deny !== undefined ? { deny: flags.deny } : {}),
		};
	}
	if (flags.template !== undefined) {
		options.template = flags.template as TemplateRef;
	}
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

/** Make storage errors actionable in the CLI (custom-image storages are SDK-only). */
function forCli(error: unknown): unknown {
	if (
		error instanceof MachineError &&
		error.code === "E_STORAGE" &&
		error.message.includes("was created from a custom distro image")
	) {
		return new MachineError("E_STORAGE", error.message, {
			hint: "This storage was created from a custom distro image; resume it through the Node SDK with the same { path } or { url } template, or use another storage name.",
			cause: error.cause ?? error,
		});
	}
	return error;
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
		streams.stderr.write(renderError(forCli(error), { color, debug: streams.debug }));
		return { ok: false, code: exitCodeFor(error) };
	}
}

/** Forward a guest byte stream to a host stream as it arrives. */
async function pumpStream(
	stream: ReadableStream<Uint8Array>,
	target: NodeJS.WritableStream,
): Promise<void> {
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			if (!target.write(value)) {
				await new Promise<void>((resolve) => {
					target.once("drain", resolve);
				});
			}
		}
	} catch {
		// The stream errors when the machine stops; the exit status reports it.
	}
}

async function runOneShot(
	vm: MachineInstance,
	command: string,
	flags: GlobalFlags,
	streams: CliStreams,
	color: boolean,
): Promise<number> {
	if (flags.json) {
		let result: ExecResult;
		try {
			result = await vm.exec(command);
		} catch (error) {
			streams.stderr.write(renderError(error, { color, debug: streams.debug }));
			return exitCodeFor(error);
		}
		streams.stdout.write(formatJsonResult(result));
		if (result.exitCode !== null) {
			return result.exitCode;
		}
		if (result.signal !== null) {
			return 128 + result.signal;
		}
		return 1;
	}

	// Stream output as it arrives (no 64 MiB buffer limit, real-time output).
	let proc: Process;
	try {
		proc = await vm.spawn(command);
	} catch (error) {
		streams.stderr.write(renderError(error, { color, debug: streams.debug }));
		return exitCodeFor(error);
	}
	let interrupted: NodeJS.Signals | undefined;
	const untrap = streams.signals
		? trapSignals(
				(signal) => {
					if (interrupted !== undefined) {
						return;
					}
					interrupted = signal;
					void vm.stop().catch(() => {});
				},
				["SIGINT", "SIGTERM"],
			)
		: undefined;
	try {
		const stdoutPump = pumpStream(proc.stdout, streams.stdout);
		const stderrPump = pumpStream(proc.stderr, streams.stderr);
		let exit: ExitStatus;
		try {
			exit = await proc.exited;
		} catch (error) {
			await Promise.all([stdoutPump, stderrPump]);
			if (interrupted !== undefined) {
				return signalExitCode(interrupted);
			}
			streams.stderr.write(renderError(error, { color, debug: streams.debug }));
			return exitCodeFor(error);
		}
		await Promise.all([stdoutPump, stderrPump]);
		if (interrupted !== undefined) {
			return signalExitCode(interrupted);
		}
		if (exit.exitCode !== null) {
			return exit.exitCode;
		}
		if (exit.signal !== null) {
			return 128 + exit.signal;
		}
		return 1;
	} finally {
		untrap?.();
	}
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
			// The stream closes when the machine stops or the reader is cancelled.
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
				["SIGHUP", "SIGINT", "SIGTERM"],
			)
		: undefined;

	let cleanedUp = false;
	const cleanup = (): void => {
		if (cleanedUp) {
			return;
		}
		cleanedUp = true;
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
		{ kind: "quit" } | { kind: "exit"; code: number } | { kind: "error"; error: unknown };

	const terminalOutcome: Promise<TerminalOutcome> = term.exited.then(
		(status) => ({
			kind: "exit" as const,
			code:
				status.exitCode !== null
					? status.exitCode
					: status.signal !== null
						? 128 + status.signal
						: 0,
		}),
		(error: unknown) => ({ kind: "error" as const, error }),
	);

	let outcome: TerminalOutcome;
	try {
		stdin.setRawMode?.(true);
		stdin.resume();
		stdin.on("data", onData);
		stdout.on("resize", onResize);
		outcome = await Promise.race([
			quitRequested.then(() => ({ kind: "quit" as const })),
			terminalOutcome,
		]);
	} finally {
		cleanup();
	}

	if (outcome.kind === "error") {
		await reader.cancel().catch(() => undefined);
		stderr.write(renderError(outcome.error, { color, debug: streams.debug }));
		return exitCodeFor(outcome.error);
	}
	if (outcome.kind === "exit") {
		await pump;
		return outcome.code;
	}
	// Ctrl-] or a signal: stop forwarding output, end the line; main stops the VM.
	for (const endpoint of endpoints) {
		void endpoint.close().catch(() => {});
	}
	await reader.cancel().catch(() => undefined);
	await pump;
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
		const runtime = createNodeRuntime();
		try {
			const entries = [];
			for (const template of OFFICIAL_TEMPLATES) {
				const installed = await runtime.templateInstalled(template.name);
				entries.push({
					name: template.name,
					description: template.description,
					status: template.base === "base" ? "built-in" : installed ? "installed" : "not installed",
				});
			}
			streams.stdout.write(formatTemplateList(entries, { color: colorOut }));
			return 0;
		} catch (error) {
			streams.stderr.write(renderError(error, { color: colorErr, debug: streams.debug }));
			return exitCodeFor(error);
		}
	}
	if (command.kind === "template-install") {
		const runtime = createNodeRuntime();
		try {
			await runtime.installTemplate(command.name);
		} catch (error) {
			streams.stderr.write(renderError(error, { color: colorErr, debug: streams.debug }));
			return exitCodeFor(error);
		}
		streams.stdout.write(
			command.name === "@nocket/base"
				? "@nocket/base is built in — nothing to install\n"
				: `installed ${command.name}\n`,
		);
		return 0;
	}
	if (command.kind === "template-remove") {
		const runtime = createNodeRuntime();
		try {
			const removed = await runtime.removeTemplate(command.name);
			streams.stdout.write(
				removed ? `removed ${command.name}\n` : `${command.name} is not installed\n`,
			);
			return 0;
		} catch (error) {
			streams.stderr.write(renderError(error, { color: colorErr, debug: streams.debug }));
			return exitCodeFor(error);
		}
	}

	if (command.kind === "storage-list") {
		try {
			const entries = await listStorages();
			streams.stdout.write(
				command.flags.json
					? `${JSON.stringify(entries)}\n`
					: formatStorageList(entries, { color: colorOut }),
			);
			return 0;
		} catch (error) {
			streams.stderr.write(renderError(error, { color: colorErr, debug: streams.debug }));
			return exitCodeFor(error);
		}
	}
	if (command.kind === "storage-remove") {
		try {
			const result = await removeStorage(command.name);
			streams.stdout.write(
				command.flags.json
					? `${JSON.stringify(result)}\n`
					: `removed storage "${result.name}" (${result.removed.join(", ")})\n`,
			);
			return 0;
		} catch (error) {
			streams.stderr.write(renderError(error, { color: colorErr, debug: streams.debug }));
			return exitCodeFor(error);
		}
	}
	if (command.kind === "storage-export") {
		try {
			const output = resolve(streams.cwd, command.output ?? `${command.name}.nocket`);
			const result = await exportStorage(command.name, output);
			streams.stdout.write(
				command.flags.json
					? `${JSON.stringify(result)}\n`
					: `exported storage "${result.name}" to ${result.path} (${formatBytes(result.bytes)}, ${result.blocks} blocks, sha256 ${result.sha256})\n`,
			);
			return 0;
		} catch (error) {
			streams.stderr.write(renderError(error, { color: colorErr, debug: streams.debug }));
			return exitCodeFor(error);
		}
	}
	if (command.kind === "storage-import") {
		try {
			const source = resolve(streams.cwd, command.file);
			const result = await importStorage(source, {
				...(command.name !== undefined ? { name: command.name } : {}),
				...(command.force ? { force: true } : {}),
			});
			streams.stdout.write(
				command.flags.json
					? `${JSON.stringify(result)}\n`
					: `${result.replaced ? "replaced" : "imported"} storage "${result.name}" from ${source} (${result.template}, ${result.blocks} blocks)\n`,
			);
			return 0;
		} catch (error) {
			streams.stderr.write(renderError(error, { color: colorErr, debug: streams.debug }));
			return exitCodeFor(error);
		}
	}

	const flags = command.flags;

	if (command.kind === "shell" && (streams.stdin.isTTY !== true || streams.stdout.isTTY !== true)) {
		return writeUsageError(
			streams,
			colorErr,
			new UsageError(
				"the interactive shell needs a TTY",
				'Use: nocket run "<command>" for scripted use.',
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
	const prepared: PreparedBoot = {
		options: buildBootOptions(
			flags,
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
