import assert from "node:assert/strict";
import { test } from "node:test";
import { MachineError } from "../src/errors.ts";
import { BUILTIN_TEMPLATES, getRecipe, isBuiltinTemplate } from "../src/recipes.ts";
import {
	recipeCacheKey,
	storageNameFor,
	templateLabel,
	validateStorageName,
	validateTemplateRef,
} from "../src/template.ts";

const SHA = "a".repeat(64);

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return error instanceof MachineError ? error.code : `not-machine-error:${String(error)}`;
	}
	return undefined;
}

test("built-in templates are base, alpine, python-node and ffmpeg", () => {
	assert.deepEqual(
		BUILTIN_TEMPLATES.map((r) => r.name),
		["base", "alpine", "python-node", "ffmpeg"],
	);
	const pythonNode = getRecipe("python-node");
	assert.equal(pythonNode.base, "alpine");
	assert.deepEqual(pythonNode.packages, ["python3", "nodejs", "npm"]);
	assert.deepEqual(
		pythonNode.verify.map((v) => v.cmd),
		["python3 -c 'print(6*7)'", "node -e 'console.log(6*7)'"],
	);
	assert.deepEqual(
		pythonNode.verify.map((v) => v.expect),
		["42", "42"],
	);
	const ffmpeg = getRecipe("ffmpeg");
	assert.deepEqual(ffmpeg.packages, ["ffmpeg"]);
	assert.ok(
		ffmpeg.verify.some((v) => v.cmd === "ffmpeg -version" && v.expect === "ffmpeg version"),
	);
	assert.deepEqual(getRecipe("base").packages, []);
	assert.deepEqual(getRecipe("alpine").packages, []);
	assert.equal(isBuiltinTemplate("python-node"), true);
	assert.equal(isBuiltinTemplate("nope"), false);
	assert.equal(isBuiltinTemplate(42), false);
});

test("validateTemplateRef accepts built-in names, url refs and path refs", () => {
	assert.equal(validateTemplateRef("base"), "base");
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

test("validateTemplateRef rejects bad refs with precise codes", () => {
	assert.equal(
		codeOf(() => validateTemplateRef("nope")),
		"E_TEMPLATE",
	);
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
});

test("templateLabel and storage names", () => {
	assert.equal(templateLabel("python-node"), "python-node");
	assert.equal(templateLabel({ url: "https://example.com/alpine.erofs" }), "custom");
	assert.equal(templateLabel({ path: "/tmp/alpine.erofs" }), "custom");
	assert.equal(storageNameFor("ephemeral", "python-node"), undefined);
	assert.equal(storageNameFor("persist", "python-node"), "python-node");
	assert.equal(storageNameFor("persist", "custom"), "custom");
	assert.equal(storageNameFor({ name: "work" }, "python-node"), "work");
	for (const bad of ["", "-bad", "has space", "../escape", "a/b", "x".repeat(65), ".hidden"]) {
		assert.equal(
			codeOf(() => validateStorageName(bad)),
			"E_OPTION",
			`should reject ${JSON.stringify(bad)}`,
		);
	}
	assert.equal(
		codeOf(() => storageNameFor({ name: "bad name" }, "base")),
		"E_OPTION",
	);
	assert.equal(validateStorageName("Work_1.2-3"), "Work_1.2-3");
});

test("recipeCacheKey is deterministic and changes with recipe or engine version", () => {
	const recipe = getRecipe("python-node");
	const a = recipeCacheKey(recipe, "0.3.0-261211-8c60aa6");
	const b = recipeCacheKey(getRecipe("python-node"), "0.3.0-261211-8c60aa6");
	assert.equal(a, b);
	assert.match(a, /^python-node-[0-9a-f]{16}$/);
	assert.notEqual(a, recipeCacheKey(recipe, "0.3.0-261212-000000"));
	const modified = { ...recipe, packages: [...recipe.packages, "git"] };
	assert.notEqual(a, recipeCacheKey(modified, "0.3.0-261211-8c60aa6"));
	const modifiedVerify = { ...recipe, verify: [{ cmd: "true", expect: "" }] };
	assert.notEqual(a, recipeCacheKey(modifiedVerify, "0.3.0-261211-8c60aa6"));
});
