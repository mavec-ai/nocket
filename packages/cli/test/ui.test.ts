import assert from "node:assert/strict";
import { test } from "node:test";
import { MachineError } from "@nocket/node";
import {
	colorEnabled,
	formatBanner,
	formatBytes,
	formatJsonResult,
	formatStorageList,
	formatTemplateList,
	ProgressPrinter,
	renderError,
	stripAnsi,
} from "../src/ui.ts";

const info = {
	name: "nocket" as const,
	version: "0.2.0",
	engine: "0.3.0-test",
	template: "@nocket/base",
	memoryMiB: 512,
	cpus: 1,
	storage: "ephemeral",
	network: "on" as const,
	state: "running" as const,
	transport: "inline",
	mounts: ["/work"],
	supports: { storage: true, hostEndpoints: true },
};

test("colorEnabled respects TTY and NO_COLOR", () => {
	assert.equal(colorEnabled({ isTTY: true, env: {} }), true);
	assert.equal(colorEnabled({ isTTY: false, env: {} }), false);
	assert.equal(colorEnabled({ isTTY: true, env: { NO_COLOR: "1" } }), false);
	assert.equal(colorEnabled({ isTTY: true, env: { NO_COLOR: "" } }), false);
	assert.equal(colorEnabled({ isTTY: true, env: { TERM: "dumb" } }), false);
});

test("formatBanner shows machine facts, readiness and the ephemeral hint", () => {
	const banner = formatBanner(info, { elapsedMs: 312, color: false });
	assert.match(banner, /nocket 0\.2\.0/);
	assert.match(banner, /@nocket\/base/);
	assert.match(banner, /512 MiB/);
	assert.match(banner, /1 CPU/);
	assert.match(banner, /ephemeral/);
	assert.match(banner, /ready in 312 ms/);
	assert.match(banner, /Ctrl-\] to quit/);
	assert.match(banner, /--storage <name> keeps changes/);
	assert.equal(banner.includes("\u001b["), false);

	const colored = formatBanner(info, { elapsedMs: 1000, color: true });
	assert.equal(colored.includes("\u001b["), true);
	assert.match(stripAnsi(colored), /ready in 1\.0 s/);

	const persistent = formatBanner(
		{ ...info, storage: "work", template: "@nocket/alpine", memoryMiB: 1024, cpus: 2 },
		{ elapsedMs: 50, color: false },
	);
	assert.match(persistent, /storage: work/);
	assert.match(persistent, /1024 MiB/);
	assert.match(persistent, /2 CPUs/);
	assert.match(persistent, /@nocket\/alpine/);
	assert.doesNotMatch(persistent, /discarded/);
});

test("renderError formats MachineError with hint and unexpected errors without", () => {
	const err = new MachineError("E_TEMPLATE", 'unknown template: "nope"', {
		hint: "Official templates: @nocket/base, @nocket/alpine (aliases: base, alpine).",
	});
	const plain = renderError(err, { color: false });
	assert.match(plain, /^error: unknown template: "nope"/);
	assert.match(plain, /hint: Official templates/);
	assert.equal(plain.includes("\u001b["), false);
	const colored = renderError(err, { color: true });
	assert.match(stripAnsi(colored), /error: unknown template/);
	assert.equal(colored.includes("\u001b["), true);

	const unexpected = renderError(new TypeError("boom"), { color: false });
	assert.match(unexpected, /error: unexpected error: boom/);
	assert.match(unexpected, /NOCKET_DEBUG=1/);
	const debug = renderError(new TypeError("boom"), { color: false, debug: true });
	assert.match(debug, /TypeError: boom/);
});

test("formatJsonResult prints a single JSON line with the four result fields", () => {
	const line = formatJsonResult({ stdout: "out\n", stderr: "err\n", exitCode: 3, signal: null });
	assert.equal(line, '{"stdout":"out\\n","stderr":"err\\n","exitCode":3,"signal":null}\n');
	assert.deepEqual(JSON.parse(line), {
		stdout: "out\n",
		stderr: "err\n",
		exitCode: 3,
		signal: null,
	});
	const signalled = formatJsonResult({ stdout: "", stderr: "", exitCode: null, signal: 9 });
	assert.deepEqual(JSON.parse(signalled), { stdout: "", stderr: "", exitCode: null, signal: 9 });
});

test("formatTemplateList aligns names, statuses and descriptions", () => {
	const text = formatTemplateList(
		[
			{ name: "@nocket/base", description: "Base shell", status: "built-in" },
			{ name: "@nocket/alpine", description: "Alpine Linux", status: "not installed" },
		],
		{ color: false },
	);
	assert.equal(
		text,
		"@nocket/base    built-in       Base shell\n@nocket/alpine  not installed  Alpine Linux\n",
	);
	const colored = formatTemplateList(
		[{ name: "@nocket/base", description: "Base shell", status: "built-in" }],
		{ color: true },
	);
	assert.equal(colored.includes("\u001b["), true);
	assert.equal(stripAnsi(colored), "@nocket/base  built-in  Base shell\n");
});

class FakeStream {
	chunks: string[] = [];
	isTTY: boolean;
	constructor(isTTY: boolean) {
		this.isTTY = isTTY;
	}
	write(chunk: string): boolean {
		this.chunks.push(chunk);
		return true;
	}
	get text(): string {
		return this.chunks.join("");
	}
}

test("ProgressPrinter rewrites one line for events and prints the ready line", () => {
	const stream = new FakeStream(true);
	const printer = new ProgressPrinter(stream, { enabled: true, color: false });
	printer.update({ stage: "support" });
	printer.update({ stage: "template", detail: "@nocket/base" });
	printer.update({ stage: "download", detail: "25%" });
	printer.update({ stage: "download", detail: "50%" });
	printer.update({ stage: "boot", detail: "@nocket/base" });
	printer.update({ stage: "ready" });
	const text = stream.text;
	assert.match(text, /checking engine/);
	assert.match(text, /preparing @nocket\/base/);
	assert.match(text, /downloading alpine.*25%/);
	assert.match(text, /downloading alpine.*50%/);
	assert.match(text, /booting @nocket\/base/);
	assert.equal(text.includes("\u001b["), false, "NO_COLOR output has no ANSI escapes");
	assert.equal(text.includes("\n"), false, "progress stays on one rewritten line");

	printer.finish(info, 420);
	assert.match(stream.text, /ready in 420 ms/);
	assert.equal(printer.active, false);

	const second = new ProgressPrinter(new FakeStream(true), { enabled: true, color: false });
	second.update({ stage: "template", detail: "@nocket/alpine" });
	second.clear();
	assert.equal(second.active, false);
});

test("ProgressPrinter is silent when disabled or not a TTY", () => {
	const disabled = new FakeStream(true);
	const a = new ProgressPrinter(disabled, { enabled: false, color: false });
	a.update({ stage: "boot", detail: "@nocket/base" });
	a.finish(info, 10);
	assert.equal(disabled.text, "");

	const piped = new FakeStream(false);
	const b = new ProgressPrinter(piped, { enabled: true, color: false });
	b.update({ stage: "boot", detail: "@nocket/base" });
	b.finish(info, 10);
	assert.equal(piped.text, "");
});

test("formatBytes and formatStorageList render storage states", () => {
	assert.equal(formatBytes(undefined), "—");
	assert.equal(formatBytes(0), "0 B");
	assert.equal(formatBytes(1023), "1023 B");
	assert.equal(formatBytes(1024), "1.0 KiB");
	assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MiB");
	assert.equal(formatBytes(4 * 1024 * 1024 * 1024), "4.0 GiB");
	assert.equal(formatStorageList([], { color: false }), "no storages\n");
	const entries = [
		{
			name: "work",
			status: "ready" as const,
			base: "alpine" as const,
			template: "@nocket/alpine" as const,
			createdAt: "2026-12-19T01:02:03.000Z",
			sizeBytes: 4 * 1024 * 1024 * 1024,
			allocatedBytes: 1536 * 1024,
		},
		{
			name: "busy",
			status: "in-use" as const,
			base: "base" as const,
			template: "@nocket/base" as const,
			createdAt: "2026-12-18T01:02:03.000Z",
			pid: 4242,
		},
		{
			name: "broken",
			status: "corrupt" as const,
			detail: 'metadata for storage "broken" is corrupt',
		},
	];
	const text = formatStorageList(entries, { color: false });
	const lines = text.trimEnd().split("\n");
	assert.match(lines[0] ?? "", /^NAME\s+TEMPLATE\s+CREATED\s+USED\s+STATUS$/);
	assert.match(lines[1] ?? "", /^work\s+@nocket\/alpine\s+2026-12-19\s+1\.5 MiB\s+ready$/);
	assert.match(lines[2] ?? "", /^busy\s+@nocket\/base\s+2026-12-18\s+—\s+in use \(pid 4242\)$/);
	assert.match(lines[3] ?? "", /^broken\s+—\s+—\s+—\s+corrupt\s+metadata for storage/);
	assert.equal(text.includes("\u001b["), false);
	const colored = formatStorageList(entries, { color: true });
	assert.equal(colored.includes("\u001b["), true);
	assert.match(stripAnsi(colored), /work\s+@nocket\/alpine/);
});
