import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fs } from "unkernel";
import { MachineError } from "../src/errors.ts";
import { normalizeGuestPath, resolveMount } from "../src/path.ts";

const fakeFs = {} as Fs;

function expectPathError(fn: () => unknown, pattern: RegExp): void {
	assert.throws(fn, (err: unknown) => {
		assert.ok(err instanceof MachineError);
		assert.equal(err.code, "E_PATH");
		assert.match(err.message, pattern);
		return true;
	});
}

test("normalizeGuestPath normalizes absolute POSIX paths", () => {
	assert.equal(normalizeGuestPath("/work/a.txt"), "/work/a.txt");
	assert.equal(normalizeGuestPath("/work/"), "/work");
	assert.equal(normalizeGuestPath("//work//a"), "/work/a");
	assert.equal(normalizeGuestPath("/work/./a/../b"), "/work/b");
	assert.equal(normalizeGuestPath("/work/../../etc/passwd"), "/etc/passwd");
	assert.equal(normalizeGuestPath("/../x"), "/x");
	assert.equal(normalizeGuestPath("/"), "/");
});

test("normalizeGuestPath rejects relative and empty paths", () => {
	expectPathError(() => normalizeGuestPath("work/a"), /absolute/);
	expectPathError(() => normalizeGuestPath(""), /absolute/);
});

test("resolveMount picks the longest matching mount on a segment boundary", () => {
	const mounts = new Map<string, Fs>([
		["/work", fakeFs],
		["/work/deep", fakeFs],
		["/data", fakeFs],
	]);
	const a = resolveMount(mounts, "/work/a/b.txt");
	assert.equal(a.root, "/work");
	assert.equal(a.rel, "/a/b.txt");
	assert.equal(a.fs, fakeFs);

	const root = resolveMount(mounts, "/work");
	assert.equal(root.root, "/work");
	assert.equal(root.rel, "/");

	const deep = resolveMount(mounts, "/work/deep/file");
	assert.equal(deep.root, "/work/deep");
	assert.equal(deep.rel, "/file");
});

test("resolveMount does not match sibling prefixes", () => {
	const mounts = new Map<string, Fs>([["/work", fakeFs]]);
	expectPathError(() => resolveMount(mounts, "/workshop/x"), /not inside a host mount/);
	expectPathError(() => resolveMount(mounts, "/etc/passwd"), /not inside a host mount/);
});

test("resolveMount normalizes before matching (escapes are rejected)", () => {
	const mounts = new Map<string, Fs>([["/work", fakeFs]]);
	expectPathError(() => resolveMount(mounts, "/work/../etc/passwd"), /not inside a host mount/);
});
