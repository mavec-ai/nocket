import assert from "node:assert/strict";
import { test } from "node:test";
import { MachineError } from "../src/errors.ts";
import {
	OFFICIAL_TEMPLATES,
	officialTemplate,
	storageNameFor,
	templateBase,
	templateLabel,
	validateStorageName,
	validateTemplateRef,
} from "../src/templates.ts";

const SHA = "a".repeat(64);

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return error instanceof MachineError ? error.code : `not-machine-error:${String(error)}`;
	}
	return undefined;
}

test("official templates are @nocket/base and @nocket/alpine with short aliases", () => {
	assert.deepEqual(
		OFFICIAL_TEMPLATES.map((entry) => [entry.name, entry.alias, entry.base]),
		[
			["@nocket/base", "base", "base"],
			["@nocket/alpine", "alpine", "alpine"],
		],
	);
	for (const entry of OFFICIAL_TEMPLATES) {
		assert.ok(entry.description.length > 10);
		assert.equal(officialTemplate(entry.name), entry);
		assert.equal(officialTemplate(entry.alias), entry);
	}
	assert.equal(officialTemplate("python-node"), undefined);
	assert.equal(officialTemplate("@other/base"), undefined);
});

test("validateTemplateRef canonicalizes official names and aliases", () => {
	assert.equal(validateTemplateRef("base"), "@nocket/base");
	assert.equal(validateTemplateRef("@nocket/base"), "@nocket/base");
	assert.equal(validateTemplateRef("alpine"), "@nocket/alpine");
	assert.equal(validateTemplateRef("@nocket/alpine"), "@nocket/alpine");
});

test("validateTemplateRef accepts url and path image references", () => {
	assert.deepEqual(validateTemplateRef({ url: "https://example.com/alpine.erofs" }), {
		url: "https://example.com/alpine.erofs",
	});
	assert.deepEqual(validateTemplateRef({ url: "https://example.com/a.erofs", sha256: SHA }), {
		url: "https://example.com/a.erofs",
		sha256: SHA,
	});
	assert.deepEqual(validateTemplateRef({ path: "/tmp/alpine.erofs" }), {
		path: "/tmp/alpine.erofs",
	});
});

test("validateTemplateRef rejects bad references with precise codes and hints", () => {
	const unknown = (() => {
		try {
			validateTemplateRef("nope");
		} catch (error) {
			return error as MachineError;
		}
		return undefined;
	})();
	assert.equal(unknown?.code, "E_TEMPLATE");
	assert.match(unknown?.message ?? "", /unknown template/);
	assert.match(unknown?.hint ?? "", /@nocket\/base, @nocket\/alpine/);

	const pythonNode = (() => {
		try {
			validateTemplateRef("python-node");
		} catch (error) {
			return error as MachineError;
		}
		return undefined;
	})();
	assert.equal(pythonNode?.code, "E_TEMPLATE");
	assert.match(pythonNode?.message ?? "", /not built in/);
	assert.match(pythonNode?.hint ?? "", /@nocket\/alpine/);
	assert.match(pythonNode?.hint ?? "", /\/etc\/kw-apk-enable/);
	assert.match(pythonNode?.hint ?? "", /sudo apk add python3 nodejs npm/);

	const ffmpeg = (() => {
		try {
			validateTemplateRef("ffmpeg");
		} catch (error) {
			return error as MachineError;
		}
		return undefined;
	})();
	assert.equal(ffmpeg?.code, "E_TEMPLATE");
	assert.match(ffmpeg?.hint ?? "", /\/etc\/kw-apk-enable/);
	assert.match(ffmpeg?.hint ?? "", /sudo apk add ffmpeg/);

	assert.equal(
		codeOf(() => validateTemplateRef("")),
		"E_TEMPLATE",
	);
	assert.equal(
		codeOf(() => validateTemplateRef(null)),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => validateTemplateRef(42)),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => validateTemplateRef({})),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => validateTemplateRef({ url: "https://x/a", path: "/a" })),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => validateTemplateRef({ url: "http://x/a" })),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => validateTemplateRef({ url: "https://x/a", sha256: "xyz" })),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => validateTemplateRef({ path: "/a", sha256: SHA })),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => validateTemplateRef({ url: "https://x/a", extra: 1 })),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => validateTemplateRef("@nocket/unknown")),
		"E_TEMPLATE",
	);
});

test("templateLabel, templateBase and storage names resolve aliases", () => {
	assert.equal(templateLabel("@nocket/base"), "@nocket/base");
	assert.equal(templateLabel("@nocket/alpine"), "@nocket/alpine");
	assert.equal(templateLabel("base"), "@nocket/base");
	assert.equal(templateLabel("alpine"), "@nocket/alpine");
	assert.equal(templateLabel({ url: "https://example.com/alpine.erofs" }), "custom");
	assert.equal(templateLabel({ path: "/tmp/alpine.erofs" }), "custom");

	assert.equal(templateBase("@nocket/base"), "base");
	assert.equal(templateBase("@nocket/alpine"), "alpine");
	assert.equal(templateBase("base"), "base");
	assert.equal(templateBase("alpine"), "alpine");
	assert.equal(templateBase({ url: "https://example.com/alpine.erofs" }), "custom");
	assert.equal(templateBase({ path: "/tmp/alpine.erofs" }), "custom");

	assert.equal(storageNameFor("ephemeral", "@nocket/base"), undefined);
	assert.equal(storageNameFor("persist", "@nocket/base"), "base");
	assert.equal(storageNameFor("persist", "alpine"), "alpine");
	assert.equal(storageNameFor("persist", "@nocket/alpine"), "alpine");
	assert.equal(storageNameFor("persist", { path: "/img.erofs" }), "custom");
	assert.equal(storageNameFor({ name: "work" }, "@nocket/alpine"), "work");
	assert.equal(storageNameFor({ name: "work" }, "base"), "work");

	for (const bad of ["", "-bad", "has space", "../escape", "a/b", "x".repeat(65), ".hidden"]) {
		assert.equal(
			codeOf(() => validateStorageName(bad)),
			"E_OPTION",
			`should reject ${JSON.stringify(bad)}`,
		);
	}
	assert.equal(
		codeOf(() => storageNameFor({ name: "bad name" }, "@nocket/base")),
		"E_OPTION",
	);
	assert.equal(
		codeOf(() => storageNameFor({ name: "work", size: 1 } as never, "@nocket/base")),
		"E_OPTION",
	);
	assert.equal(validateStorageName("Work_1.2-3"), "Work_1.2-3");
});
