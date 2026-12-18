import assert from "node:assert/strict";
import { test } from "node:test";
import { HELP_TEXT, parseArgs, UsageError } from "../src/args.ts";

function parseError(argv: string[]): UsageError {
	try {
		parseArgs(argv);
	} catch (error) {
		assert.ok(error instanceof UsageError, `expected UsageError, got ${String(error)}`);
		return error;
	}
	assert.fail(`expected ${JSON.stringify(argv)} to fail`);
}

test("no arguments runs the interactive shell with defaults", () => {
	assert.deepEqual(parseArgs([]), {
		kind: "shell",
		flags: {
			ports: [],
			json: false,
			quiet: false,
		},
	});
});

test("help and version win anywhere before --", () => {
	assert.deepEqual(parseArgs(["--help"]), { kind: "help" });
	assert.deepEqual(parseArgs(["-h"]), { kind: "help" });
	assert.deepEqual(parseArgs(["help"]), { kind: "help" });
	assert.deepEqual(parseArgs(["run", "--help", "echo hi"]), { kind: "help" });
	assert.deepEqual(parseArgs(["--version"]), { kind: "version" });
	assert.deepEqual(parseArgs(["-v"]), { kind: "version" });
	assert.deepEqual(parseArgs(["template", "list", "-h"]), { kind: "help" });
	assert.ok(HELP_TEXT.includes("vmly run"));
	assert.ok(HELP_TEXT.includes("--storage"));
	assert.ok(HELP_TEXT.includes("Examples:"));
});

test("run collects the command from positional words and flags in any order", () => {
	assert.deepEqual(parseArgs(["run", "echo", "hello"]), {
		kind: "run",
		command: "echo hello",
		flags: { ports: [], json: false, quiet: false },
	});
	assert.deepEqual(
		parseArgs([
			"run",
			"--json",
			"-t",
			"alpine",
			"--memory",
			"1024",
			"--cpus=2",
			"--storage",
			"work",
			"--workdir",
			"/tmp/project",
			"--no-net",
			"echo hi",
			"--quiet",
		]),
		{
			kind: "run",
			command: "echo hi",
			flags: {
				template: "alpine",
				memory: 1024,
				cpus: 2,
				storage: "work",
				workdir: "/tmp/project",
				noNet: true,
				ports: [],
				json: true,
				quiet: true,
			},
		},
	);
});

test("-- stops flag parsing and keeps the rest as command words", () => {
	assert.deepEqual(parseArgs(["run", "--", "--json", "-t"]), {
		kind: "run",
		command: "--json -t",
		flags: { ports: [], json: false, quiet: false },
	});
});

test("shell flags: ports repeat, ephemeral, quiet", () => {
	assert.deepEqual(parseArgs(["shell", "--port", "3000", "--port=8080", "-q", "--ephemeral"]), {
		kind: "shell",
		flags: { ports: [3000, 8080], json: false, quiet: true, ephemeral: true },
	});
	assert.deepEqual(parseArgs(["--ephemeral", "--template", "alpine"]), {
		kind: "shell",
		flags: { ports: [], json: false, quiet: false, ephemeral: true, template: "alpine" },
	});
});

test("template list and template build", () => {
	assert.deepEqual(parseArgs(["template", "list"]), {
		kind: "template-list",
		flags: { ports: [], json: false, quiet: false },
	});
	assert.deepEqual(parseArgs(["template", "build", "python-node", "--quiet"]), {
		kind: "template-build",
		name: "python-node",
		flags: { ports: [], json: false, quiet: true },
	});
});

test("usage errors: conflicts, missing values and unsupported flags", () => {
	assert.match(parseError(["run"]).message, /missing command/);
	assert.match(parseError(["shell", "extra"]).message, /unexpected argument/);
	assert.match(parseError(["nope"]).message, /unknown command: nope/);
	assert.match(parseError(["--bogus"]).message, /unknown option: --bogus/);
	assert.match(parseError(["-x"]).message, /unknown option: -x/);
	assert.match(parseError(["run", "--template"]).message, /--template needs a value/);
	assert.match(parseError(["run", "--template="]).message, /--template needs a value/);
	assert.match(
		parseError(["run", "--storage", "a", "--ephemeral", "true"]).message,
		/--storage and --ephemeral/,
	);
	assert.match(parseError(["shell", "--json"]).message, /--json only works with "vmly run"/);
	assert.match(
		parseError(["run", "true", "--port", "3000"]).message,
		/--port only works with the interactive shell/,
	);
	const missingTemplateAction = parseError(["template"]);
	assert.match(
		`${missingTemplateAction.message}\n${missingTemplateAction.hint}`,
		/template list.*template build/s,
	);
	assert.match(parseError(["template", "nope"]).message, /unknown template command: nope/);
	assert.match(parseError(["template", "build"]).message, /missing template name/);
	assert.match(parseError(["template", "build", "nope"]).message, /unknown template: nope/);
	assert.match(parseError(["template", "build", "base", "extra"]).message, /unexpected argument/);
	assert.match(
		parseError(["template", "list", "--template", "alpine"]).message,
		/not supported for "vmly template list"/,
	);
	assert.match(
		parseError(["template", "build", "base", "--workdir", "/tmp"]).message,
		/not supported for "vmly template build"/,
	);
});

test("usage errors: numeric option validation", () => {
	for (const bad of ["0", "-1", "abc", "1.5", "10", "70000", "1e3"]) {
		assert.match(parseError(["run", "--memory", bad, "true"]).message, /--memory/, `memory ${bad}`);
	}
	for (const bad of ["0", "17", "abc", "1.5"]) {
		assert.match(parseError(["run", "--cpus", bad, "true"]).message, /--cpus/, `cpus ${bad}`);
	}
	for (const bad of ["0", "65536", "abc", "3000x"]) {
		assert.match(parseError(["shell", "--port", bad]).message, /--port/, `port ${bad}`);
	}
	assert.match(parseError(["run", "--storage", "bad name", "true"]).message, /--storage/);
	assert.match(parseError(["run", "--storage", "../x", "true"]).message, /--storage/);
	assert.match(parseError(["run", "-t", "", "true"]).message, /--template/);
});

test("repeated single-value options: last one wins", () => {
	const command = parseArgs([
		"run",
		"--memory",
		"512",
		"--memory",
		"1024",
		"--template",
		"base",
		"-t",
		"alpine",
		"true",
	]);
	assert.equal(command.kind, "run");
	if (command.kind === "run") {
		assert.equal(command.flags.memory, 1024);
		assert.equal(command.flags.template, "alpine");
	}
});
