import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createNode, MachineError } from "../src/index.ts";
import { exportStorage, importStorage, listStorages, removeStorage } from "../src/runtime.ts";

async function rejectsWith(promise: Promise<unknown>, code: string, pattern?: RegExp) {
	let caught: unknown;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof MachineError, `expected MachineError, got ${String(caught)}`);
	assert.equal(caught.code, code, `message: ${caught.message}`);
	if (pattern !== undefined) {
		assert.match(`${caught.message}\n${caught.hint ?? ""}`, pattern);
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

test("storage export/import round-trips guest files across machines and removes sidecars", async () => {
	const cacheDir = await mkdtemp(join(tmpdir(), "nocket-storage-vm-"));
	try {
		const { Machine } = createNode({ cacheDir });
		const vm = await Machine.boot({ storage: { name: "origin" } });
		await vm.exec("sh", [
			"-c",
			"echo hello-from-origin > /data/hello.txt; mkdir -p /data/dir && echo nested > /data/dir/n.txt",
		]);
		const listedWhileRunning = await listStorages({ cacheDir });
		assert.equal(listedWhileRunning[0]?.status, "in-use");
		await rejectsWith(removeStorage("origin", { cacheDir }), "E_STORAGE", /in use/);
		await rejectsWith(
			exportStorage("origin", join(cacheDir, "origin.nocket"), { cacheDir }),
			"E_STORAGE",
			/in use/,
		);

		const snapshot = await vm.snapshot();
		assert.ok(snapshot.bytes.byteLength > 0);
		assert.equal(vm.state, "stopped");
		const storageDir = join(cacheDir, "storage");
		const entriesAfterSnapshot = await readdir(storageDir);
		const sidecar = entriesAfterSnapshot.find((name) => name.endsWith(".kwsnap"));
		assert.ok(
			sidecar !== undefined,
			`snapshot should create a .kwsnap sidecar: ${entriesAfterSnapshot.join(", ")}`,
		);

		const archive = join(cacheDir, "origin.nocket");
		const exported = await exportStorage("origin", archive, { cacheDir });
		assert.ok(exported.blocks > 0);
		assert.equal(exported.diskSize, 4 * 1024 * 1024 * 1024);

		const removed = await removeStorage("origin", { cacheDir });
		assert.ok(removed.removed.includes("origin.img"));
		assert.ok(removed.removed.includes("origin.json"));
		assert.ok(removed.removed.includes(sidecar), "remove must clean the snapshot sidecar");
		assert.equal(await exists(join(storageDir, "origin.img")), false);
		assert.equal(await exists(join(storageDir, "origin.json")), false);
		assert.equal(await exists(join(storageDir, sidecar)), false);
		assert.deepEqual(await listStorages({ cacheDir }), []);

		const imported = await importStorage(archive, { cacheDir, name: "restored" });
		assert.equal(imported.name, "restored");
		assert.equal(imported.template, "@nocket/base");
		assert.equal(imported.replaced, false);
		assert.equal((await listStorages({ cacheDir }))[0]?.status, "ready");

		const resumed = await Machine.boot({ storage: { name: "restored" } });
		try {
			assert.equal(resumed.info.template, "@nocket/base");
			assert.equal((await resumed.exec("cat /data/hello.txt")).stdout, "hello-from-origin\n");
			assert.equal((await resumed.exec("cat /data/dir/n.txt")).stdout, "nested\n");
			await resumed.exec("sh", ["-c", "echo after-import > /data/after.txt"]);
		} finally {
			await resumed.stop();
		}

		// A second import of the same archive must not clobber the newer state.
		await rejectsWith(
			importStorage(archive, { cacheDir, name: "restored" }),
			"E_STORAGE",
			/already exists/,
		);
		const check = await Machine.boot({ storage: { name: "restored" } });
		try {
			assert.equal((await check.exec("cat /data/after.txt")).stdout, "after-import\n");
		} finally {
			await check.stop();
		}
	} finally {
		await rm(cacheDir, { recursive: true, force: true });
	}
});
