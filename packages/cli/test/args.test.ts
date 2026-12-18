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
	assert.ok(HELP_TEXT.includes("nocket run"));
	assert.ok(HELP_TEXT.includes("nocket template install"));
	assert.ok(HELP_TEXT.includes("@nocket/base"));
	assert.ok(HELP_TEXT.includes("@nocket/alpine"));
	assert.ok(HELP_TEXT.includes("/etc/kw-apk-enable"));
	assert.ok(HELP_TEXT.includes("sudo apk add"));
	assert.ok(HELP_TEXT.includes("--allow <host>"));
	assert.ok(HELP_TEXT.includes("--deny <host>"));
	assert.ok(HELP_TEXT.includes("Examples:"));
	assert.equal(HELP_TEXT.includes("python-node"), false);
	assert.equal(HELP_TEXT.includes("template build"), false);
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

test("template list, install and remove resolve official names and aliases", () => {
	const defaults = { ports: [], json: false, quiet: false };
	assert.deepEqual(parseArgs(["template", "list"]), { kind: "template-list", flags: defaults });
	assert.deepEqual(parseArgs(["template", "install", "@nocket/alpine"]), {
		kind: "template-install",
		name: "@nocket/alpine",
		flags: defaults,
	});
	assert.deepEqual(parseArgs(["template", "install", "alpine", "--quiet"]), {
		kind: "template-install",
		name: "@nocket/alpine",
		flags: { ...defaults, quiet: true },
	});
	assert.deepEqual(parseArgs(["template", "remove", "@nocket/base"]), {
		kind: "template-remove",
		name: "@nocket/base",
		flags: defaults,
	});
});

test("network policy flags are repeatable and conflict with --no-net", () => {
	const run = parseArgs([
		"run",
		"--allow",
		"example.com",
		"--allow=*.example.org",
		"--deny",
		"bad.example",
		"echo hi",
	]);
	assert.equal(run.kind, "run");
	if (run.kind === "run") {
		assert.deepEqual(run.flags.allow, ["example.com", "*.example.org"]);
		assert.deepEqual(run.flags.deny, ["bad.example"]);
		assert.equal(run.command, "echo hi");
	}
	const shell = parseArgs(["shell", "--deny", "169.254.169.254"]);
	assert.equal(shell.kind, "shell");
	if (shell.kind === "shell") {
		assert.deepEqual(shell.flags.deny, ["169.254.169.254"]);
		assert.equal(shell.flags.allow, undefined);
	}
	const conflict = parseError(["run", "--no-net", "--allow", "example.com", "true"]);
	assert.match(conflict.message, /--no-net cannot be combined with --allow or --deny/);
	assert.match(conflict.hint ?? "", /filtered network/);
	assert.match(parseError(["run", "--allow"]).message, /--allow needs a value/);
	assert.match(parseError(["run", "--allow=", "true"]).message, /--allow needs a value/);
	assert.match(parseError(["run", "--deny=", "true"]).message, /--deny needs a value/);
	assert.match(
		parseError(["template", "list", "--allow", "example.com"]).message,
		/--allow is not supported for "nocket template list"/,
	);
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
	assert.match(parseError(["shell", "--json"]).message, /--json only works with "nocket run"/);
	assert.match(
		parseError(["run", "true", "--port", "3000"]).message,
		/--port only works with the interactive shell/,
	);
});

test("template subcommand usage errors", () => {
	const missing = parseError(["template"]);
	assert.match(`${missing.message}\n${missing.hint}`, /template list.*install.*remove/s);
	assert.match(
		parseError(["template", "build", "base"]).message,
		/unknown template command: build/,
	);
	assert.match(parseError(["template", "install"]).message, /missing template name/);
	assert.match(parseError(["template", "remove"]).message, /missing template name/);
	const unknown = parseError(["template", "install", "python-node"]);
	assert.match(unknown.message, /unknown template: python-node/);
	assert.match(unknown.hint ?? "", /@nocket\/base, @nocket\/alpine/);
	assert.match(parseError(["template", "remove", "nope"]).message, /unknown template: nope/);
	assert.match(
		parseError(["template", "install", "alpine", "extra"]).message,
		/unexpected argument: extra/,
	);
	assert.match(parseError(["template", "list", "extra"]).message, /unexpected argument: extra/);
	assert.match(
		parseError(["template", "list", "--template", "alpine"]).message,
		/not supported for "nocket template list"/,
	);
	assert.match(
		parseError(["template", "install", "@nocket/base", "--workdir", "/tmp"]).message,
		/not supported for "nocket template install"/,
	);
	assert.match(
		parseError(["template", "remove", "@nocket/base", "--json"]).message,
		/not supported for "nocket template remove"/,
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

test("storage commands parse list, remove, export and import options", () => {
	const defaults = { ports: [], json: false, quiet: false };
	assert.deepEqual(parseArgs(["storage", "list"]), { kind: "storage-list", flags: defaults });
	assert.deepEqual(parseArgs(["storage", "list", "--json"]), {
		kind: "storage-list",
		flags: { ...defaults, json: true },
	});
	assert.deepEqual(parseArgs(["storage", "remove", "work"]), {
		kind: "storage-remove",
		name: "work",
		flags: defaults,
	});
	assert.deepEqual(parseArgs(["storage", "export", "work"]), {
		kind: "storage-export",
		name: "work",
		flags: defaults,
	});
	assert.deepEqual(parseArgs(["storage", "export", "work", "backup.nocket", "--json"]), {
		kind: "storage-export",
		name: "work",
		output: "backup.nocket",
		flags: { ...defaults, json: true },
	});
	assert.deepEqual(parseArgs(["storage", "import", "backup.nocket"]), {
		kind: "storage-import",
		file: "backup.nocket",
		force: false,
		flags: defaults,
	});
	assert.deepEqual(
		parseArgs(["storage", "import", "backup.nocket", "--name", "copy", "--force", "-q"]),
		{
			kind: "storage-import",
			file: "backup.nocket",
			name: "copy",
			force: true,
			flags: { ...defaults, quiet: true },
		},
	);
	assert.ok(HELP_TEXT.includes("nocket storage list"));
	assert.ok(HELP_TEXT.includes("nocket storage export"));
	assert.ok(HELP_TEXT.includes("--force"));
});

test("storage commands reject missing values, bad names and unrelated flags", () => {
	assert.match(parseError(["storage"]).message, /missing storage command/);
	assert.match(parseError(["storage", "bogus"]).message, /unknown storage command: bogus/);
	assert.match(parseError(["storage", "list", "extra"]).message, /unexpected argument: extra/);
	assert.match(parseError(["storage", "list", "--force"]).message, /--force is not supported/);
	assert.match(parseError(["storage", "remove"]).message, /missing storage name/);
	assert.match(parseError(["storage", "remove", "../bad"]).message, /invalid storage name/);
	assert.match(parseError(["storage", "remove", "work", "extra"]).message, /unexpected argument/);
	assert.match(parseError(["storage", "export"]).message, /missing storage name/);
	assert.match(parseError(["storage", "export", "work", "a", "b"]).message, /unexpected argument/);
	assert.match(parseError(["storage", "import"]).message, /missing archive file/);
	assert.match(parseError(["storage", "import", "a", "b"]).message, /unexpected argument/);
	assert.match(
		parseError(["storage", "import", "a", "--name", "bad/name"]).message,
		/invalid storage name/,
	);
	assert.match(parseError(["run", "--name", "x", "echo"]).message, /--name only works/);
	assert.match(parseError(["run", "--force", "echo"]).message, /--force only works/);
});
