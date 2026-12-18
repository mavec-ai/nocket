import assert from "node:assert/strict";
import { test } from "node:test";
import packageJson from "../package.json" with { type: "json" };
import {
	HELP_TEXT,
	MCP_VERSION,
	type McpConfig,
	McpUsageError,
	parseMcpArgs,
} from "../src/config.ts";

function parseConfig(argv: string[], cwd = "/tmp/work"): McpConfig {
	const parsed = parseMcpArgs(argv, { cwd });
	assert.equal(parsed.kind, "run");
	if (parsed.kind !== "run") {
		throw new Error("expected run");
	}
	return parsed.config;
}

function parseError(argv: string[]): McpUsageError {
	try {
		parseMcpArgs(argv);
	} catch (error) {
		assert.ok(error instanceof McpUsageError, `expected McpUsageError, got ${String(error)}`);
		return error;
	}
	assert.fail(`expected ${JSON.stringify(argv)} to fail`);
}

test("parseMcpArgs defaults are safe and documented", () => {
	assert.deepEqual(parseConfig([]), {
		template: "@nocket/alpine",
		storage: "ephemeral",
		memoryMiB: 1024,
		cpus: 1,
		network: "off",
		allow: [],
		deny: [],
		mounts: [],
		idleTimeoutMs: 900_000,
		execTimeoutMs: 120_000,
		maxExecTimeoutMs: 600_000,
		maxOutputBytes: 1_048_576,
	});
	assert.equal(parseMcpArgs(["--help"]).kind, "help");
	assert.equal(parseMcpArgs(["-h"]).kind, "help");
	assert.equal(parseMcpArgs(["--version"]).kind, "version");
	assert.equal(parseMcpArgs(["-v"]).kind, "version");
	assert.equal(MCP_VERSION, packageJson.version);
	assert.ok(HELP_TEXT.includes("@nocket/alpine"));
	assert.ok(HELP_TEXT.includes("sandbox_exec"));
	assert.ok(HELP_TEXT.includes("--mount <guest=host>"));
	assert.ok(HELP_TEXT.includes("--allow"));
	assert.ok(HELP_TEXT.includes("--force") === false);
});

test("parseMcpArgs parses every option including inline values and aliases", () => {
	const config = parseConfig(
		[
			"--template",
			"base",
			"--storage=work",
			"--memory",
			"2048",
			"--cpus=2",
			"--net",
			"on",
			"--allow",
			"dl-cdn.alpinelinux.org",
			"--allow=*.npmjs.org",
			"--deny",
			"evil.example",
			"--mount",
			"/workspace=project",
			"--mount=/data=/tmp/data",
			"--cache-dir",
			"cache",
			"--idle-timeout",
			"0",
			"--exec-timeout",
			"30",
			"--max-exec-timeout",
			"90",
			"--max-output-bytes",
			"4096",
		],
		"/srv/agent",
	);
	assert.deepEqual(config, {
		template: "@nocket/base",
		storage: "work",
		memoryMiB: 2048,
		cpus: 2,
		network: "on",
		allow: ["dl-cdn.alpinelinux.org", "*.npmjs.org"],
		deny: ["evil.example"],
		mounts: [
			{ guest: "/workspace", host: "/srv/agent/project" },
			{ guest: "/data", host: "/tmp/data" },
		],
		cacheDir: "/srv/agent/cache",
		idleTimeoutMs: 0,
		execTimeoutMs: 30_000,
		maxExecTimeoutMs: 90_000,
		maxOutputBytes: 4096,
	});
	assert.equal(parseConfig(["-t", "alpine", "--storage", "ephemeral"]).template, "@nocket/alpine");
});

test("allow/deny imply network on unless --net off conflicts", () => {
	assert.equal(parseConfig(["--allow", "example.com"]).network, "on");
	assert.equal(parseConfig(["--deny", "example.com"]).network, "on");
	assert.equal(parseConfig(["--net", "on"]).network, "on");
	assert.equal(parseConfig(["--net", "off"]).network, "off");
	assert.match(
		parseError(["--net", "off", "--allow", "example.com"]).message,
		/cannot be combined/,
	);
	assert.match(parseError(["--net", "off", "--deny", "example.com"]).message, /cannot be combined/);
});

test("parseMcpArgs rejects invalid options and values with hints", () => {
	const cases: Array<[string[], RegExp]> = [
		[["--template", "nope"], /unknown template/],
		[["--storage", "../bad"], /--storage must be/],
		[["--memory", "1"], /--memory must be an integer between 64 and 65536/],
		[["--memory", "1.5"], /--memory must be an integer/],
		[["--cpus", "0"], /--cpus must be an integer between 1 and 16/],
		[["--cpus", "17"], /--cpus must be an integer/],
		[["--net", "maybe"], /--net must be "off" or "on"/],
		[["--idle-timeout", "-1"], /--idle-timeout must be an integer/],
		[["--idle-timeout", "86401"], /--idle-timeout must be an integer/],
		[["--exec-timeout", "0"], /--exec-timeout must be an integer/],
		[["--max-output-bytes", "0"], /--max-output-bytes must be an integer/],
		[["--max-output-bytes", "999999999"], /--max-output-bytes must be an integer/],
		[["--mount", "workspace=/tmp"], /guest path must be an absolute guest path/],
		[["--mount", "/=/tmp"], /cannot mount over the guest root/],
		[["--mount", "/a/../b=/tmp"], /must not contain "\.\."/],
		[["--mount", "/workspace="], /--mount must be <guest>=<host>/],
		[["--mount", "/workspace=/a", "--mount", "/workspace=/b"], /duplicate --mount/],
		[["--allow"], /--allow needs a value/],
		[["--storage="], /--storage needs a value/],
		[["--bogus"], /unknown option: --bogus/],
		[["positional"], /unexpected argument: positional/],
		[["--exec-timeout", "600", "--max-exec-timeout", "60"], /must be at least --exec-timeout/],
	];
	for (const [argv, pattern] of cases) {
		const error = parseError(argv);
		assert.match(`${error.message}\n${error.hint ?? ""}`, pattern, JSON.stringify(argv));
		assert.ok(error.hint !== undefined && error.hint.length > 0, JSON.stringify(argv));
	}
	const longDefault = parseConfig(["--exec-timeout", "700"]);
	assert.equal(longDefault.execTimeoutMs, 700_000);
	assert.equal(longDefault.maxExecTimeoutMs, 700_000);
});
