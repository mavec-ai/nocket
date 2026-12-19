// OPFS storage integration tests for @nocket/web (Phase C).
//
// WebKit ephemeral contexts refuse OPFS (like private windows), so the OPFS
// functional suite runs in a persistent browser context for every engine;
// a separate WebKit ephemeral check proves default IDB storage still works and
// OPFS opt-in fails cleanly there.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createNode } from "../../node/src/index.ts";
import {
	exportStorage as nodeExportStorage,
	importStorage as nodeImportStorage,
	removeStorage as nodeRemoveStorage,
} from "../../node/src/runtime.ts";
import webPackage from "../package.json" with { type: "json" };
import {
	launchBrowser,
	launchPersistentContext,
	resolveBrowserTargets,
} from "./browser-launch.mjs";
import { createDistServer } from "./test-server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const require = createRequire(import.meta.url);
const engineRoot = dirname(require.resolve("unkernel/package.json"));
const engineVersion = JSON.parse(readFileSync(join(engineRoot, "package.json"), "utf8")).version;

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

assert.ok(existsSync(join(dist, "index.mjs")), "dist/index.mjs must be built first");
assert.ok(statSync(join(dist, "index.mjs")).size > 1000);
const indexSource = readFileSync(join(dist, "index.mjs"), "utf8");
assert.ok(indexSource.includes("migrateStorage"), "bundle must export migrateStorage");
assert.ok(indexSource.includes("KWOPFSH1"), "bundle must contain the OPFS header codec");
assert.ok(
	sha256(join(dist, "unkernel.wasm")) === sha256(join(engineRoot, "dist", "unkernel.wasm")),
);

const server = createDistServer({ dist });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/`;

const PAGE_HELPERS = `
	const load = () => import("/index.mjs");
	const errorOf = async (promise) => {
		try {
			await promise;
			return null;
		} catch (error) {
			return {
				machine: error?.name === "MachineError" || error?.code !== undefined,
				code: error?.code ?? null,
				message: String(error?.message ?? error),
				hint: error?.hint ?? null,
			};
		}
	};
	const idbNames = async () =>
		typeof indexedDB.databases === "function"
			? (await indexedDB.databases()).map((entry) => entry.name ?? "")
			: [];
	const opfsNames = async () => {
		const root = await navigator.storage.getDirectory();
		let kw;
		try {
			kw = await root.getDirectoryHandle("kwdisk", { create: false });
		} catch (error) {
			if (error?.name === "NotFoundError") return [];
			throw error;
		}
		const names = [];
		for await (const [name, handle] of kw.entries()) {
			if (handle.kind === "directory") names.push(name);
		}
		return names.sort();
	};
	const metaOf = (name) => JSON.parse(localStorage.getItem("nocket:storage:" + name) ?? "null");
	const blobHeader = async (blob) => {
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const prefix = new TextDecoder().decode(bytes.subarray(0, 2048));
		const first = prefix.indexOf("\\n");
		const second = prefix.indexOf("\\n", first + 1);
		return {
			bytes,
			magic: prefix.startsWith("NOCKET-STORAGE-BACKUP 1\\n"),
			header: JSON.parse(prefix.slice(first + 1, second)),
		};
	};
`;

async function runSuite(context, target) {
	const page = await context.newPage();
	const pageErrors = [];
	page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
	page.on("console", (message) => {
		if (message.type() === "error") {
			pageErrors.push(`console.error: ${message.text()}`);
		}
	});
	await page.goto(baseUrl);

	const basic = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const out = {};
		const mod = await load();
		out.exports = {
			createWebNocket: typeof mod.createWebNocket === "function",
			migrateStorage: typeof mod.migrateStorage === "function",
			listStorages: typeof mod.listStorages === "function",
			exportStorage: typeof mod.exportStorage === "function",
			importStorage: typeof mod.importStorage === "function",
			removeStorage: typeof mod.removeStorage === "function",
			opfs: typeof (await navigator.storage.getDirectory) === "function",
		};
		const OpfsMachine = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const vm = await OpfsMachine.boot({ storage: { name: "opfs-store" } });
		out.info = vm.info;
		out.write = await vm.exec("sh", ["-c", "echo opfs-1 > /data/opfs-note.txt"]);
		const meta = metaOf("opfs-store");
		out.meta = meta;
		out.opfsDirs = await opfsNames();
		out.idbDbs = await idbNames();
		out.inUse = (await mod.listStorages()).find((entry) => entry.name === "opfs-store");
		out.exportInUse = await errorOf(mod.exportStorage("opfs-store"));
		out.removeInUse = await errorOf(mod.removeStorage("opfs-store"));
		await vm.stop();
		out.ready = (await mod.listStorages()).find((entry) => entry.name === "opfs-store");
		// A default runtime (storageBackend defaults to idb) must open an existing OPFS record.
		const resumed = await mod.Machine.boot({ storage: { name: "opfs-store" } });
		try {
			out.resumed = {
				transport: resumed.info.transport,
				file: (await resumed.exec("cat /data/opfs-note.txt")).stdout,
			};
			await resumed.exec("sh", ["-c", "echo opfs-2 >> /data/opfs-note.txt"]);
			out.snapshotSource = await resumed.exec("cat /data/opfs-note.txt");
			const snap = await resumed.snapshot();
			out.afterSnapshotState = resumed.state;
			out.afterSnapshotList = (await mod.listStorages()).find(
				(entry) => entry.name === "opfs-store",
			);
			await resumed.restore(snap);
			out.afterRestore = {
				state: resumed.state,
				file: (await resumed.exec("cat /data/opfs-note.txt")).stdout,
			};
		} finally {
			await resumed.stop();
		}
		const exported = await mod.exportStorage("opfs-store");
		const parsed = await blobHeader(exported);
		out.export = {
			size: exported.size,
			type: exported.type,
			magic: parsed.magic,
			header: parsed.header,
		};
		out.removed = await mod.removeStorage("opfs-store");
		out.afterRemove = {
			listed: (await mod.listStorages()).some((entry) => entry.name === "opfs-store"),
			meta: localStorage.getItem("nocket:storage:opfs-store"),
			opfsDirs: await opfsNames(),
		};
		return out;
	})()`);

	assert.deepEqual(basic.exports, {
		createWebNocket: true,
		migrateStorage: true,
		listStorages: true,
		exportStorage: true,
		importStorage: true,
		removeStorage: true,
		opfs: true,
	});
	assert.equal(basic.info.version, webPackage.version);
	assert.equal(basic.info.storage, "opfs-store");
	assert.equal(basic.info.transport, "messages");
	assert.equal(basic.write.exitCode, 0);
	assert.equal(basic.meta.version, 2);
	assert.equal(basic.meta.name, "opfs-store");
	assert.equal(basic.meta.backend, "opfs");
	assert.equal(basic.meta.diskName, "nocket.opfs-store");
	assert.match(basic.meta.diskVersion, /^v1@[0-9a-f]{16}$/);
	assert.ok(basic.opfsDirs.includes(`nocket.opfs-store-${basic.meta.diskVersion}`));
	assert.equal(
		basic.idbDbs.some((name) => name.startsWith("kwdisk:nocket.opfs-store-")),
		false,
	);
	assert.equal(basic.inUse.status, "in-use");
	assert.equal(basic.inUse.backend, "opfs");
	assert.match(basic.inUse.detail, /in use by another tab or machine/);
	assert.equal(basic.exportInUse.code, "E_STORAGE");
	assert.match(basic.exportInUse.message, /in use by another tab or machine/);
	assert.equal(basic.removeInUse.code, "E_STORAGE");
	assert.equal(basic.ready.status, "ready");
	assert.equal(basic.ready.backend, "opfs");
	assert.deepEqual(basic.resumed, { transport: "messages", file: "opfs-1\n" });
	assert.equal(basic.snapshotSource.stdout, "opfs-1\nopfs-2\n");
	assert.equal(basic.afterSnapshotState, "stopped");
	assert.equal(basic.afterSnapshotList.status, "ready");
	assert.deepEqual(basic.afterRestore, { state: "running", file: "opfs-1\nopfs-2\n" });
	assert.equal(basic.export.type, "application/octet-stream");
	assert.equal(basic.export.magic, true);
	assert.equal(basic.export.header.format, "nocket-storage");
	assert.equal(basic.export.header.version, 1);
	assert.equal(basic.export.header.name, "opfs-store");
	assert.equal(basic.export.header.base, "base");
	assert.equal(basic.export.header.template, "@nocket/base");
	assert.equal(basic.export.header.engine, engineVersion);
	assert.equal(basic.export.header.disk.format, "kwsparse+gzip");
	assert.equal(basic.export.header.disk.size, 4 * 1024 * 1024 * 1024);
	assert.equal(basic.export.header.disk.blockSize, 4096);
	assert.ok(basic.export.header.disk.blocks > 0);
	assert.match(basic.export.header.disk.sha256, /^[a-f0-9]{64}$/);
	assert.deepEqual(basic.removed, {
		name: "opfs-store",
		removed: [`kwdisk/nocket.opfs-store-${basic.meta.diskVersion}`, "nocket:storage:opfs-store"],
	});
	assert.deepEqual(basic.afterRemove, {
		listed: false,
		meta: null,
		opfsDirs: basic.opfsDirs.filter(
			(name) => name !== `nocket.opfs-store-${basic.meta.diskVersion}`,
		),
	});

	// -----------------------------------------------------------------------
	// Cross-backend archive round-trips, atomic imports, legacy metadata
	// -----------------------------------------------------------------------
	const roundtrip = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const out = {};
		const mod = await load();
		const OpfsMachine = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const makeStorage = async (name, backend, file, content) => {
			const Machine = mod.createWebNocket({ transport: "worker", storageBackend: backend }).Machine;
			const vm = await Machine.boot({ storage: { name } });
			try {
				const res = await vm.exec("sh", ["-c", 'printf "%s\\n" "$1" > "$2"', "test", content, file]);
				if (res.exitCode !== 0) throw new Error("write failed: " + res.stderr);
			} finally {
				await vm.stop();
			}
			return metaOf(name);
		};
		const readFile = async (name, file) => {
			const vm = await mod.Machine.boot({ storage: { name } });
			try {
				const expected = await vm.exec("cat", [file]);
				const absent = await vm.exec("test", ["-f", file]);
				return { expected: expected.stdout, exit: expected.exitCode, exists: absent.exitCode === 0 };
			} finally {
				await vm.stop();
			}
		};

		// OPFS -> IDB archive import
		const opfsMeta = await makeStorage("rt-source", "opfs", "/data/from-opfs.txt", "opfs-exported");
		const opfsBlob = await mod.exportStorage("rt-source");
		const archiveBytes = new Uint8Array(await opfsBlob.arrayBuffer());
		const toIdb = await mod.importStorage(archiveBytes.slice(), { name: "rt-idb" });
		out.toIdb = { result: toIdb, meta: metaOf("rt-idb") };
		out.toIdbRead = await readFile("rt-idb", "/data/from-opfs.txt");
		const idbBlob = await mod.exportStorage("rt-idb");
		const idbArchiveBytes = new Uint8Array(await idbBlob.arrayBuffer());

		// IDB -> OPFS archive import
		const toOpfs = await mod.importStorage(idbArchiveBytes.slice(), {
			name: "rt-opfs2",
			backend: "opfs",
		});
		out.toOpfs = { result: toOpfs, meta: metaOf("rt-opfs2") };
		out.toOpfsRead = await readFile("rt-opfs2", "/data/from-opfs.txt");

		out.badBackend = await errorOf(
			mod.importStorage(archiveBytes.slice(), { name: "rt-bad-backend", backend: "bogus" }),
		);
		out.badBackendLeftovers = {
			meta: localStorage.getItem("nocket:storage:rt-bad-backend"),
			dirs: (await opfsNames()).filter((name) => name.includes("rt-bad-backend")),
			dbs: (await idbNames()).filter((name) => name.includes("rt-bad-backend")),
		};

		// Conflict + corrupt archive force failures leave both backends intact.
		out.conflict = await errorOf(mod.importStorage(archiveBytes.slice(), { name: "rt-idb" }));
		const corrupt = archiveBytes.slice();
		corrupt[corrupt.length - 1] ^= 0xff;
		const idbMetaBefore = localStorage.getItem("nocket:storage:rt-idb");
		out.corruptIdb = await errorOf(
			mod.importStorage(corrupt.slice(), { name: "rt-idb", force: true }),
		);
		out.corruptIdbIntact = {
			metaSame: localStorage.getItem("nocket:storage:rt-idb") === idbMetaBefore,
			read: await readFile("rt-idb", "/data/from-opfs.txt"),
		};
		const opfsMetaBefore = localStorage.getItem("nocket:storage:rt-opfs2");
		out.corruptOpfs = await errorOf(
			mod.importStorage(corrupt.slice(), { name: "rt-opfs2", backend: "opfs", force: true }),
		);
		out.corruptOpfsIntact = {
			metaSame: localStorage.getItem("nocket:storage:rt-opfs2") === opfsMetaBefore,
			read: await readFile("rt-opfs2", "/data/from-opfs.txt"),
		};

		// Simulated IDB seed failure during forced import: staging DB removed, old intact.
		const oldIdbDb = "kwdisk:nocket.rt-idb-" + JSON.parse(idbMetaBefore).diskVersion;
		const originalPut = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = function (...args) {
			const dbName = this.transaction?.db?.name ?? "";
			if (dbName.startsWith("kwdisk:nocket.rt-idb-v1@") && dbName !== oldIdbDb) {
				throw new DOMException("simulated quota failure", "QuotaExceededError");
			}
			return originalPut.apply(this, args);
		};
		try {
			out.idbStagingFail = await errorOf(
				mod.importStorage(idbArchiveBytes.slice(), { name: "rt-idb", force: true }),
			);
		} finally {
			IDBObjectStore.prototype.put = originalPut;
		}
		out.idbStagingLeftovers = {
			metaSame: localStorage.getItem("nocket:storage:rt-idb") === idbMetaBefore,
			dbs: (await idbNames()).filter((name) => name.startsWith("kwdisk:nocket.rt-idb-")),
			read: await readFile("rt-idb", "/data/from-opfs.txt"),
		};

		// Simulated quota rejection during forced OPFS import: old OPFS dir/metadata intact.
		const oldOpfsDir = "nocket.rt-opfs2-" + JSON.parse(opfsMetaBefore).diskVersion;
		const storageProto = Object.getPrototypeOf(navigator.storage);
		const estimateDescriptor = Object.getOwnPropertyDescriptor(storageProto, "estimate");
		Object.defineProperty(storageProto, "estimate", {
			value: async () => ({ quota: 1024, usage: 0 }),
			configurable: true,
			writable: true,
		});
		try {
			out.opfsQuotaFail = await errorOf(
				mod.importStorage(idbArchiveBytes.slice(), { name: "rt-opfs2", backend: "opfs", force: true }),
			);
		} finally {
			if (estimateDescriptor !== undefined) {
				Object.defineProperty(storageProto, "estimate", estimateDescriptor);
			} else {
				delete storageProto.estimate;
			}
		}
		out.opfsQuotaLeftovers = {
			metaSame: localStorage.getItem("nocket:storage:rt-opfs2") === opfsMetaBefore,
			dirs: (await opfsNames()).filter((name) => name.startsWith("nocket.rt-opfs2-")),
			read: await readFile("rt-opfs2", "/data/from-opfs.txt"),
		};

		// Simulated OPFS write failure (after staging starts): staging dir removed, no metadata.
		const fileHandleProto = FileSystemFileHandle.prototype;
		const writableDescriptor = Object.getOwnPropertyDescriptor(fileHandleProto, "createWritable");
		let writeFailurePatch = false;
		try {
			const originalWritable = fileHandleProto.createWritable;
			Object.defineProperty(fileHandleProto, "createWritable", {
				value: function (...args) {
					if (this.name === "e0" || this.name === "meta") {
						throw new DOMException("simulated OPFS write failure", "QuotaExceededError");
					}
					return originalWritable.apply(this, args);
				},
				configurable: true,
				writable: true,
			});
			writeFailurePatch = true;
			out.opfsWriteFail = await errorOf(
				mod.importStorage(idbArchiveBytes.slice(), {
					name: "rt-opfs-fail",
					backend: "opfs",
				}),
			);
		} finally {
			if (writeFailurePatch && writableDescriptor !== undefined) {
				Object.defineProperty(fileHandleProto, "createWritable", writableDescriptor);
			} else if (writeFailurePatch) {
				delete fileHandleProto.createWritable;
			}
		}
		out.opfsWriteLeftovers = {
			meta: localStorage.getItem("nocket:storage:rt-opfs-fail"),
			dirs: (await opfsNames()).filter((name) => name.startsWith("nocket.rt-opfs-fail-")),
			dbs: (await idbNames()).filter((name) => name.includes("rt-opfs-fail")),
		};

		// Successful forced replacement stages a new OPFS generation and removes the old one.
		const replacementMeta = await makeStorage(
			"rt-replace-src",
			"idb",
			"/data/new.txt",
			"replacement-content",
		);
		const replacementBytes = new Uint8Array(
			await (await mod.exportStorage("rt-replace-src")).arrayBuffer(),
		);
		out.forcedOpfs = await mod.importStorage(replacementBytes.slice(), {
			name: "rt-opfs2",
			backend: "opfs",
			force: true,
		});
		out.forcedOpfsMeta = metaOf("rt-opfs2");
		out.forcedOpfsDirs = (await opfsNames()).filter((name) => name.startsWith("nocket.rt-opfs2-"));
		const replacedRead = await mod.Machine.boot({ storage: { name: "rt-opfs2" } });
		try {
			out.forcedContent = {
				newFile: (await replacedRead.exec("cat", ["/data/new.txt"])).stdout,
				oldExists: (await replacedRead.exec("test", ["-f", "/data/from-opfs.txt"])).exitCode === 0,
			};
		} finally {
			await replacedRead.stop();
		}

		// Cross-backend forced replacement IDB -> OPFS cleans up the old IDB database.
		const crossOldMeta = await makeStorage("rt-cross", "idb", "/data/old.txt", "old-content");
		const oldCrossDb = "kwdisk:nocket.rt-cross-" + crossOldMeta.diskVersion;
		out.crossForced = await mod.importStorage(replacementBytes.slice(), {
			name: "rt-cross",
			backend: "opfs",
			force: true,
		});
		out.cross = {
			meta: metaOf("rt-cross"),
			oldDbExists: (await idbNames()).includes(oldCrossDb),
			read: await readFile("rt-cross", "/data/new.txt"),
		};

		// Legacy v1 metadata + legacy kwdisk:nocket.<name>-v1 IndexedDB disk still boots/exports/removes.
		const legacySrcMeta = await makeStorage(
			"legacy-src",
			"idb",
			"/data/legacy.txt",
			"legacy-content",
		);
		const openDb = (name) => new Promise((resolve, reject) => {
			const request = indexedDB.open(name, 1);
			request.onupgradeneeded = () => {
				request.result.createObjectStore("blocks");
				request.result.createObjectStore("meta");
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const reqValue = (request) => new Promise((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const srcDb = await openDb("kwdisk:nocket.legacy-src-" + legacySrcMeta.diskVersion);
		const srcTx = srcDb.transaction(["blocks", "meta"], "readonly");
		const [keys, vals, identity, initialized, uid, gen] = await Promise.all([
			reqValue(srcTx.objectStore("blocks").getAllKeys()),
			reqValue(srcTx.objectStore("blocks").getAll()),
			reqValue(srcTx.objectStore("meta").get("identity")),
			reqValue(srcTx.objectStore("meta").get("initialized")),
			reqValue(srcTx.objectStore("meta").get("uid")),
			reqValue(srcTx.objectStore("meta").get("gen")),
		]);
		const size = /size=(\\d+) bs=4096/.exec(identity)[1];
		srcDb.close();
		const legacyDb = await openDb("kwdisk:nocket.legacy-v1");
		const legacyTx = legacyDb.transaction(["blocks", "meta"], "readwrite");
		for (let index = 0; index < keys.length; index++) {
			legacyTx.objectStore("blocks").put(vals[index], keys[index]);
		}
		legacyTx.objectStore("meta").put("nocket.legacy-v1 size=" + size + " bs=4096", "identity");
		legacyTx.objectStore("meta").put(Boolean(initialized), "initialized");
		if (uid !== undefined) legacyTx.objectStore("meta").put(uid, "uid");
		if (typeof gen === "number") legacyTx.objectStore("meta").put(gen, "gen");
		await new Promise((resolve, reject) => {
			legacyTx.oncomplete = () => resolve();
			legacyTx.onerror = () => reject(legacyTx.error);
		});
		legacyDb.close();
		localStorage.setItem(
			"nocket:storage:legacy",
			JSON.stringify({
				version: 1,
				name: "legacy",
				base: "base",
				template: "@nocket/base",
				createdAt: new Date().toISOString(),
			}),
		);
		out.legacy = {
			listed: (await mod.listStorages()).find((entry) => entry.name === "legacy"),
			read: await readFile("legacy", "/data/legacy.txt"),
			header: (await blobHeader(await mod.exportStorage("legacy"))).header,
		};
		out.legacyRemoved = await mod.removeStorage("legacy");

		// Cleanup storages created in this section.
		for (const name of [
			"rt-source",
			"rt-idb",
			"rt-opfs2",
			"rt-replace-src",
			"rt-cross",
			"legacy-src",
		]) {
			await mod.removeStorage(name).catch(() => undefined);
		}
		out.finalDirs = await opfsNames();
		out.finalDbs = await idbNames();
		return out;
	})()`);

	assert.equal(roundtrip.toIdb.result.backend, "idb");
	assert.equal(roundtrip.toIdb.meta.version, 2);
	assert.equal(roundtrip.toIdb.meta.backend, "idb");
	assert.match(roundtrip.toIdb.meta.diskVersion, /^v1@[0-9a-f]{16}$/);
	assert.deepEqual(roundtrip.toIdbRead, { expected: "opfs-exported\n", exit: 0, exists: true });
	assert.equal(roundtrip.toOpfs.result.backend, "opfs");
	assert.equal(roundtrip.toOpfs.meta.version, 2);
	assert.equal(roundtrip.toOpfs.meta.backend, "opfs");
	assert.match(roundtrip.toOpfs.meta.diskVersion, /^v1@[0-9a-f]{16}$/);
	assert.deepEqual(roundtrip.toOpfsRead, { expected: "opfs-exported\n", exit: 0, exists: true });
	assert.equal(roundtrip.badBackend.code, "E_OPTION");
	assert.match(roundtrip.badBackend.message, /import backend must be "idb" or "opfs"/);
	assert.deepEqual(roundtrip.badBackendLeftovers, { meta: null, dirs: [], dbs: [] });
	assert.equal(roundtrip.conflict.code, "E_STORAGE");
	assert.match(roundtrip.conflict.message, /already exists/);
	assert.equal(roundtrip.corruptIdb.code, "E_STORAGE");
	assert.match(roundtrip.corruptIdb.message, /checksum|gzip|invalid/i);
	assert.deepEqual(roundtrip.corruptIdbIntact, {
		metaSame: true,
		read: { expected: "opfs-exported\n", exit: 0, exists: true },
	});
	assert.equal(roundtrip.corruptOpfs.code, "E_STORAGE");
	assert.deepEqual(roundtrip.corruptOpfsIntact, {
		metaSame: true,
		read: { expected: "opfs-exported\n", exit: 0, exists: true },
	});
	assert.equal(roundtrip.idbStagingFail.code, "E_STORAGE");
	assert.match(roundtrip.idbStagingFail.message, /quota/i);
	assert.deepEqual(roundtrip.idbStagingLeftovers.dbs, [
		`kwdisk:nocket.rt-idb-${roundtrip.toIdb.meta.diskVersion}`,
	]);
	assert.equal(roundtrip.idbStagingLeftovers.metaSame, true);
	assert.deepEqual(roundtrip.idbStagingLeftovers.read, {
		expected: "opfs-exported\n",
		exit: 0,
		exists: true,
	});
	assert.equal(roundtrip.opfsQuotaFail.code, "E_STORAGE");
	assert.match(roundtrip.opfsQuotaFail.message, /quota/i);
	assert.equal(roundtrip.opfsQuotaLeftovers.metaSame, true);
	assert.equal(roundtrip.opfsQuotaLeftovers.dirs.length, 1);
	assert.match(roundtrip.opfsQuotaLeftovers.dirs[0], /^nocket\.rt-opfs2-v1@[0-9a-f]{16}$/);
	assert.deepEqual(roundtrip.opfsQuotaLeftovers.read, {
		expected: "opfs-exported\n",
		exit: 0,
		exists: true,
	});
	assert.equal(roundtrip.opfsWriteFail.code, "E_STORAGE");
	assert.match(roundtrip.opfsWriteFail.message, /quota/i);
	assert.deepEqual(roundtrip.opfsWriteLeftovers, { meta: null, dirs: [], dbs: [] });
	assert.equal(roundtrip.forcedOpfs.replaced, true);
	assert.notEqual(roundtrip.forcedOpfsMeta.diskVersion, roundtrip.toOpfs.meta.diskVersion);
	assert.deepEqual(roundtrip.forcedOpfsDirs, [
		`nocket.rt-opfs2-${roundtrip.forcedOpfsMeta.diskVersion}`,
	]);
	assert.deepEqual(roundtrip.forcedContent, {
		newFile: "replacement-content\n",
		oldExists: false,
	});
	assert.equal(roundtrip.crossForced.replaced, true);
	assert.equal(roundtrip.cross.meta.backend, "opfs");
	assert.equal(roundtrip.cross.oldDbExists, false);
	assert.deepEqual(roundtrip.cross.read, {
		expected: "replacement-content\n",
		exit: 0,
		exists: true,
	});
	assert.equal(roundtrip.legacy.listed.status, "ready");
	assert.equal(roundtrip.legacy.listed.backend, "idb");
	assert.deepEqual(roundtrip.legacy.read, {
		expected: "legacy-content\n",
		exit: 0,
		exists: true,
	});
	assert.equal(roundtrip.legacy.header.name, "legacy");
	assert.deepEqual(roundtrip.legacyRemoved.removed, [
		"kwdisk:nocket.legacy-v1",
		"nocket:storage:legacy",
	]);
	assert.deepEqual(roundtrip.finalDirs, []);
	assert.deepEqual(roundtrip.finalDbs, []);

	// -----------------------------------------------------------------------
	// OPFS list statuses, corrupt/missing/orphan cleanup, failed boot cleanup
	// -----------------------------------------------------------------------
	const statuses = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const out = {};
		const mod = await load();
		const OpfsMachine = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const source = await mod.createWebNocket({ transport: "worker", storageBackend: "idb" }).Machine.boot({
			storage: { name: "status-src" },
		});
		try {
			await source.exec("sh", ["-c", 'printf "%s\\n" "$1" > /data/status.txt', "test", "status-content"]);
		} finally {
			await source.stop();
		}
		const archive = new Uint8Array(await (await mod.exportStorage("status-src")).arrayBuffer());

		// Metadata pointing at a missing OPFS disk.
		const missingVersion = "v1@1111111111111111";
		localStorage.setItem(
			"nocket:storage:opfs-missing",
			JSON.stringify({
				version: 2,
				name: "opfs-missing",
				base: "base",
				template: "@nocket/base",
				createdAt: new Date().toISOString(),
				backend: "opfs",
				diskName: "nocket.opfs-missing",
				diskVersion: missingVersion,
			}),
		);
		out.missingList = (await mod.listStorages()).find((entry) => entry.name === "opfs-missing");
		out.missingBoot = await errorOf(OpfsMachine.boot({ storage: { name: "opfs-missing" } }));
		out.missingExport = await errorOf(mod.exportStorage("opfs-missing"));
		out.missingRemove = await mod.removeStorage("opfs-missing");

		// Corrupt OPFS header.
		const corruptImport = await mod.importStorage(archive.slice(), {
			name: "opfs-corrupt",
			backend: "opfs",
		});
		const corruptMeta = metaOf("opfs-corrupt");
		const corruptDir = "nocket.opfs-corrupt-" + corruptMeta.diskVersion;
		const root = await navigator.storage.getDirectory();
		const kw = await root.getDirectoryHandle("kwdisk", { create: false });
		const corruptHandle = await kw.getDirectoryHandle(corruptDir, { create: false });
		const corruptMetaFile = await corruptHandle.getFileHandle("meta", { create: false });
		const corruptWriter = await corruptMetaFile.createWritable();
		await corruptWriter.write(new Uint8Array(16));
		await corruptWriter.close();
		out.corruptList = (await mod.listStorages()).find((entry) => entry.name === "opfs-corrupt");
		out.corruptBoot = await errorOf(OpfsMachine.boot({ storage: { name: "opfs-corrupt" } }));
		out.corruptExport = await errorOf(mod.exportStorage("opfs-corrupt"));
		out.corruptRemoved = await mod.removeStorage("opfs-corrupt");
		out.corruptImport = { backend: corruptImport.backend };

		// Orphan valid OPFS disk (metadata removed).
		await mod.importStorage(archive.slice(), { name: "opfs-orphan", backend: "opfs" });
		const orphanMeta = metaOf("opfs-orphan");
		localStorage.removeItem("nocket:storage:opfs-orphan");
		out.orphanList = (await mod.listStorages()).find((entry) => entry.name === "opfs-orphan");
		out.orphanExport = await errorOf(mod.exportStorage("opfs-orphan"));
		out.orphanRemoved = await mod.removeStorage("opfs-orphan");
		out.orphanDirs = (await opfsNames()).filter((name) => name.includes("opfs-orphan"));
		out.orphanDir = "nocket.opfs-orphan-" + orphanMeta.diskVersion;

		// Orphan incomplete OPFS directory with no meta/header and no metadata.
		const orphanIncomplete = "nocket.opfs-orphan2-v1@2222222222222222";
		const orphanDir = await kw.getDirectoryHandle(orphanIncomplete, { create: true });
		const orphanFile = await orphanDir.getFileHandle("e0", { create: true });
		const orphanWriter = await orphanFile.createWritable();
		await orphanWriter.write(new Uint8Array(4096));
		await orphanWriter.close();
		out.orphanIncompleteList = (await mod.listStorages()).find((entry) => entry.name === "opfs-orphan2");
		out.orphanIncompleteRemoved = await mod.removeStorage("opfs-orphan2");
		out.orphanIncompleteDirs = (await opfsNames()).filter((name) => name.includes("opfs-orphan2"));

		await mod.removeStorage("status-src");
		out.finalDirs = await opfsNames();
		return out;
	})()`);

	assert.equal(statuses.missingList.status, "missing-disk");
	assert.equal(statuses.missingList.backend, "opfs");
	assert.match(statuses.missingList.detail, /OPFS/);
	assert.equal(statuses.missingBoot.code, "E_STORAGE");
	assert.match(statuses.missingBoot.message, /missing its disk/);
	assert.equal(statuses.missingExport.code, "E_STORAGE");
	assert.match(statuses.missingExport.message, /missing its disk/);
	assert.deepEqual(statuses.missingRemove.removed, ["nocket:storage:opfs-missing"]);
	assert.equal(statuses.corruptImport.backend, "opfs");
	assert.equal(statuses.corruptList.status, "corrupt");
	assert.equal(statuses.corruptList.backend, "opfs");
	assert.match(statuses.corruptList.detail, /corrupt/i);
	assert.equal(statuses.corruptBoot.code, "E_STORAGE");
	assert.match(statuses.corruptBoot.message, /corrupt disk data/);
	assert.equal(statuses.corruptExport.code, "E_STORAGE");
	assert.match(statuses.corruptExport.message, /corrupt/);
	assert.equal(statuses.corruptRemoved.removed.length, 2);
	assert.match(
		statuses.corruptRemoved.removed.join(","),
		/kwdisk\/nocket\.opfs-corrupt-v1@[0-9a-f]{16}/,
	);
	assert.equal(statuses.orphanList.status, "orphan");
	assert.equal(statuses.orphanList.backend, "opfs");
	assert.match(statuses.orphanList.detail, /no metadata/);
	assert.equal(statuses.orphanExport.code, "E_STORAGE");
	assert.match(statuses.orphanExport.message, /no metadata/);
	assert.deepEqual(statuses.orphanRemoved.removed, [`kwdisk/${statuses.orphanDir}`]);
	assert.deepEqual(statuses.orphanDirs, []);
	assert.equal(statuses.orphanIncompleteList.status, "orphan");
	assert.equal(statuses.orphanIncompleteList.backend, "opfs");
	assert.match(statuses.orphanIncompleteList.detail, /no metadata/);
	assert.deepEqual(statuses.orphanIncompleteRemoved.removed, [
		"kwdisk/nocket.opfs-orphan2-v1@2222222222222222",
	]);
	assert.deepEqual(statuses.orphanIncompleteDirs, []);
	assert.deepEqual(statuses.finalDirs, []);

	// Failed OPFS first boot must leave no metadata, OPFS directory or IDB DB,
	// and a later boot with the same name must succeed.
	await page.route(
		"**/alpine.erofs",
		(route) => route.fulfill({ status: 200, contentType: "application/octet-stream", body: "" }),
		{ times: 1 },
	);
	const failedBoot = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		const OpfsMachine = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const failure = await errorOf(
			OpfsMachine.boot({ template: "@nocket/alpine", storage: { name: "opfs-failed" } }),
		);
		const leftovers = {
			meta: localStorage.getItem("nocket:storage:opfs-failed"),
			dirs: (await opfsNames()).filter((name) => name.includes("opfs-failed")),
			dbs: (await idbNames()).filter((name) => name.includes("opfs-failed")),
		};
		const recovered = await OpfsMachine.boot({ storage: { name: "opfs-failed" } });
		try {
			await recovered.exec("sh", ["-c", 'printf "%s\\n" "$1" > /data/recovered.txt', "test", "opfs-recovered"]);
			const read = await recovered.exec("cat", ["/data/recovered.txt"]);
			const meta = metaOf("opfs-failed");
			return { failure, leftovers, read: read.stdout, meta };
		} finally {
			await recovered.stop();
		}
	})()`);
	assert.equal(failedBoot.failure.code, "E_TEMPLATE");
	assert.match(failedBoot.failure.message, /distro image/);
	assert.deepEqual(failedBoot.leftovers, { meta: null, dirs: [], dbs: [] });
	assert.equal(failedBoot.read, "opfs-recovered\n");
	assert.equal(failedBoot.meta.backend, "opfs");
	const failedCleanup = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		return mod.removeStorage("opfs-failed");
	})()`);
	assert.equal(failedCleanup.name, "opfs-failed");

	// Cross-tab OPFS lock: a second tab cannot open a running OPFS storage.
	const tabHeld = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		const OpfsMachine = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const vm = await OpfsMachine.boot({ storage: { name: "opfs-tab" } });
		window.__opfsTabVm = vm;
		await vm.exec("sh", ["-c", "echo opfs-tab > /data/tab.txt"]);
		return vm.info.storage;
	})()`);
	assert.equal(tabHeld, "opfs-tab");
	const page2 = await context.newPage();
	page2.on("pageerror", (error) => pageErrors.push(`page2 pageerror: ${error.message}`));
	page2.on("console", (message) => {
		if (message.type() === "error") pageErrors.push(`page2 console.error: ${message.text()}`);
	});
	await page2.goto(baseUrl);
	const tabLocked = await page2.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		const failure = await errorOf(mod.Machine.boot({ storage: { name: "opfs-tab" } }));
		const meta = metaOf("opfs-tab");
		return { failure, meta };
	})()`);
	assert.equal(tabLocked.failure.code, "E_STORAGE");
	assert.match(tabLocked.failure.message, /in use by another tab or machine/);
	await page.evaluate(`window.__opfsTabVm.stop()`);
	const tabReleased = await page2.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		const vm = await mod.Machine.boot({ storage: { name: "opfs-tab" } });
		try {
			return { file: (await vm.exec("cat", ["/data/tab.txt"])).stdout, transport: vm.info.transport };
		} finally {
			await vm.stop();
		}
	})()`);
	assert.deepEqual(tabReleased, { file: "opfs-tab\n", transport: "messages" });
	await page2.close();
	await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		await mod.removeStorage("opfs-tab");
	})()`);

	// -----------------------------------------------------------------------
	// Transport/network incompatibilities and CSP fallback for OPFS
	// -----------------------------------------------------------------------
	const rejections = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const out = {};
		const mod = await load();
		const OpfsMachine = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const InlineOpfs = mod.createWebNocket({ transport: "inline", storageBackend: "opfs" }).Machine;
		const InlineMachine = mod.createWebNocket({ transport: "inline" }).Machine;

		out.inlineNew = await errorOf(InlineOpfs.boot({ storage: { name: "inline-opfs" } }));
		out.inlineLeftovers = {
			meta: localStorage.getItem("nocket:storage:inline-opfs"),
			dirs: (await opfsNames()).filter((name) => name.includes("inline-opfs")),
			dbs: (await idbNames()).filter((name) => name.includes("inline-opfs")),
		};

		const net = mod.wispBackend("ws://127.0.0.1:9");
		const policy = { allow: ["example.com"] };
		out.customNetNew = await errorOf(
			OpfsMachine.boot({ net, policy, storage: { name: "net-opfs" } }),
		);
		out.customNetLeftovers = {
			meta: localStorage.getItem("nocket:storage:net-opfs"),
			dirs: (await opfsNames()).filter((name) => name.includes("net-opfs")),
			dbs: (await idbNames()).filter((name) => name.includes("net-opfs")),
		};

		const existing = await OpfsMachine.boot({ storage: { name: "opfs-existing" } });
		try {
			await existing.exec("sh", ["-c", 'printf "%s\\n" "$1" > /data/existing.txt', "test", "existing-opfs"]);
		} finally {
			await existing.stop();
		}
		const existingMeta = localStorage.getItem("nocket:storage:opfs-existing");
		out.customNetExisting = await errorOf(
			mod.Machine.boot({ net, policy, storage: { name: "opfs-existing" } }),
		);
		out.inlineExisting = await errorOf(
			InlineMachine.boot({ storage: { name: "opfs-existing" } }),
		);
		out.existingIntact = {
			metaSame: localStorage.getItem("nocket:storage:opfs-existing") === existingMeta,
			dirs: (await opfsNames()).filter((name) => name.includes("opfs-existing")),
			read: await (async () => {
				const vm = await mod.Machine.boot({ storage: { name: "opfs-existing" } });
				try {
					return (await vm.exec("cat", ["/data/existing.txt"])).stdout;
				} finally {
					await vm.stop();
				}
			})(),
		};

		// Leave an OPFS storage for the CSP page to verify blocked-worker errors.
		const cspExisting = await OpfsMachine.boot({ storage: { name: "csp-existing-opfs" } });
		try {
			await cspExisting.exec("sh", ["-c", 'printf "%s\\n" "$1" > /data/csp-existing.txt', "test", "csp-existing"]);
		} finally {
			await cspExisting.stop();
		}
		out.cspExistingMeta = localStorage.getItem("nocket:storage:csp-existing-opfs");

		await mod.removeStorage("opfs-existing");
		return out;
	})()`);

	assert.equal(rejections.inlineNew.code, "E_UNSUPPORTED");
	assert.match(
		rejections.inlineNew.message,
		/OPFS storage requires the Web Worker transport|Web Worker/,
	);
	assert.match(rejections.inlineNew.hint, /storageBackend: "idb"/);
	assert.deepEqual(rejections.inlineLeftovers, { meta: null, dirs: [], dbs: [] });
	assert.equal(rejections.customNetNew.code, "E_UNSUPPORTED");
	assert.match(rejections.customNetNew.message, /uses OPFS|Web Worker transport/);
	assert.match(rejections.customNetNew.hint, /custom network|storageBackend: "idb"/);
	assert.deepEqual(rejections.customNetLeftovers, { meta: null, dirs: [], dbs: [] });
	assert.equal(rejections.customNetExisting.code, "E_UNSUPPORTED");
	assert.match(rejections.customNetExisting.message, /uses OPFS|Web Worker transport/);
	assert.equal(rejections.inlineExisting.code, "E_UNSUPPORTED");
	assert.match(rejections.inlineExisting.message, /Web Worker transport|Web Worker/);
	assert.equal(rejections.existingIntact.metaSame, true);
	assert.equal(rejections.existingIntact.dirs.length, 1);
	assert.equal(rejections.existingIntact.read, "existing-opfs\n");

	const cspErrors = [];
	const cspPage = await context.newPage();
	cspPage.on("pageerror", (error) => cspErrors.push(`csp pageerror: ${error.message}`));
	cspPage.on("console", (message) => {
		if (message.type() !== "error") return;
		const text = message.text();
		const expected =
			/Content Security Policy|Content-Security-Policy|worker-src|Refused to load blob:/i.test(
				text,
			);
		if (!expected) {
			cspErrors.push(`csp console.error: ${text}`);
		}
	});
	await cspPage.goto(`${baseUrl}csp-none.html`);
	const csp = await cspPage.evaluate(`(async () => {
		${PAGE_HELPERS}
		const out = {};
		const mod = await load();
		const OpfsMachine = mod.createWebNocket({ storageBackend: "opfs" }).Machine;

		const idb = await mod.Machine.boot({ storage: { name: "csp-idb" } });
		try {
			out.idbInfo = idb.info;
			await idb.exec("sh", ["-c", 'printf "%s\\n" "$1" > /data/csp.txt', "test", "csp-data"]);
		} finally {
			await idb.stop();
		}
		const blob = await mod.exportStorage("csp-idb");
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const idbMeta = localStorage.getItem("nocket:storage:csp-idb");

		out.newOpfs = await errorOf(OpfsMachine.boot({ storage: { name: "csp-opfs" } }));
		out.newLeftovers = {
			meta: localStorage.getItem("nocket:storage:csp-opfs"),
			dirs: (await opfsNames()).filter((name) => name.includes("csp-opfs")),
			dbs: (await idbNames()).filter((name) => name.includes("csp-opfs")),
		};
		out.existingOpfs = await errorOf(
			mod.Machine.boot({ storage: { name: "csp-existing-opfs" } }),
		);
		out.existingMetaSame =
			localStorage.getItem("nocket:storage:csp-existing-opfs") ===
			${JSON.stringify(rejections.cspExistingMeta)};
		out.existingDirs = (await opfsNames()).filter((name) => name.includes("csp-existing-opfs"));

		out.migrate = await errorOf(mod.migrateStorage("csp-idb"));
		out.migrateIntact = {
			metaSame: localStorage.getItem("nocket:storage:csp-idb") === idbMeta,
			dirs: (await opfsNames()).filter((name) => name.includes("csp-idb")),
			dbs: (await idbNames()).filter((name) => name.includes("csp-idb")),
		};
		const stillIdb = await mod.Machine.boot({ storage: { name: "csp-idb" } });
		try {
			out.stillIdb = {
				transport: stillIdb.info.transport,
				file: (await stillIdb.exec("cat", ["/data/csp.txt"])).stdout,
			};
		} finally {
			await stillIdb.stop();
		}
		out.importOpfs = await errorOf(
			mod.importStorage(bytes.slice(), { name: "csp-import-opfs", backend: "opfs" }),
		);
		out.importLeftovers = {
			meta: localStorage.getItem("nocket:storage:csp-import-opfs"),
			dirs: (await opfsNames()).filter((name) => name.includes("csp-import-opfs")),
			dbs: (await idbNames()).filter((name) => name.includes("csp-import-opfs")),
		};
		await mod.removeStorage("csp-idb");
		return out;
	})()`);
	assert.equal(csp.idbInfo.transport, "inline");
	assert.equal(csp.newOpfs.code, "E_UNSUPPORTED");
	assert.match(csp.newOpfs.message, /OPFS storage/);
	assert.match(csp.newOpfs.message, /Web Worker|blob Web Worker/);
	assert.match(csp.newOpfs.hint, /worker-src blob:/);
	assert.match(csp.newOpfs.hint, /storageBackend: "idb"/);
	assert.deepEqual(csp.newLeftovers, { meta: null, dirs: [], dbs: [] });
	assert.equal(csp.existingOpfs.code, "E_UNSUPPORTED");
	assert.match(csp.existingOpfs.message, /OPFS storage|cannot use OPFS storage/);
	assert.equal(csp.existingMetaSame, true);
	assert.equal(csp.existingDirs.length, 1);
	assert.equal(csp.migrate.code, "E_UNSUPPORTED");
	assert.match(csp.migrate.message, /Web Worker/);
	assert.match(csp.migrate.hint, /storageBackend: "idb"/);
	assert.equal(csp.migrateIntact.metaSame, true);
	assert.deepEqual(csp.migrateIntact.dirs, []);
	assert.equal(csp.migrateIntact.dbs.length, 1);
	assert.deepEqual(csp.stillIdb, { transport: "inline", file: "csp-data\n" });
	assert.equal(csp.importOpfs.code, "E_UNSUPPORTED");
	assert.match(csp.importOpfs.message, /Web Worker/);
	assert.match(csp.importOpfs.hint, /storageBackend: "idb"/);
	assert.deepEqual(csp.importLeftovers, { meta: null, dirs: [], dbs: [] });
	await cspPage.close();
	assert.deepEqual(cspErrors, []);
	const cspCleanup = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		const removed = await mod.removeStorage("csp-existing-opfs");
		return { removed, dirs: await opfsNames() };
	})()`);
	assert.equal(cspCleanup.removed.name, "csp-existing-opfs");
	assert.deepEqual(cspCleanup.dirs, []);

	// -----------------------------------------------------------------------
	// IDB -> OPFS migration: helper, boot option, quota/rollback, snapshots
	// -----------------------------------------------------------------------
	const migration = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const out = {};
		const mod = await load();
		const makeIdb = async (name, file, content) => {
			const Machine = mod.createWebNocket({ transport: "worker", storageBackend: "idb" }).Machine;
			const vm = await Machine.boot({ storage: { name } });
			try {
				const res = await vm.exec("sh", ["-c", 'printf "%s\\n" "$1" > "$2"', "test", content, file]);
				if (res.exitCode !== 0) throw new Error("write failed: " + res.stderr);
			} finally {
				await vm.stop();
			}
			return metaOf(name);
		};
		const readFile = async (name, file) => {
			const vm = await mod.Machine.boot({ storage: { name } });
			try {
				return {
					file: (await vm.exec("cat", [file])).stdout,
					transport: vm.info.transport,
				};
			} finally {
				await vm.stop();
			}
		};
		const patchEstimate = (value) => {
			const proto = Object.getPrototypeOf(navigator.storage);
			const descriptor = Object.getOwnPropertyDescriptor(proto, "estimate");
			Object.defineProperty(proto, "estimate", {
				value: async () => value,
				configurable: true,
				writable: true,
			});
			return () => {
				if (descriptor !== undefined) Object.defineProperty(proto, "estimate", descriptor);
				else delete proto.estimate;
			};
		};

		// Basic migration + snapshot taken on IDB must restore on OPFS.
		await makeIdb("snap-mig", "/data/snap.txt", "snapshot-before");
		const snapMetaBefore = metaOf("snap-mig");
		const snapVm = await mod.Machine.boot({ storage: { name: "snap-mig" } });
		await snapVm.exec("true");
		const snap = await snapVm.snapshot();
		const snapProgress = [];
		const snapResult = await mod.migrateStorage("snap-mig", {
			onProgress: (p) => snapProgress.push(p),
		});
		const snapMetaAfter = metaOf("snap-mig");
		const snapIdbGone = !(await idbNames()).includes(
			"kwdisk:nocket.snap-mig-" + snapMetaBefore.diskVersion,
		);
		const snapOpfsDir = "nocket.snap-mig-" + snapMetaBefore.diskVersion;
		const snapOpfsPresent = (await opfsNames()).includes(snapOpfsDir);
		await snapVm.restore(snap);
		const restoredRead = await snapVm.exec("cat", ["/data/snap.txt"]);
		const restoredState = snapVm.state;
		await snapVm.stop();
		out.snapshotMigration = {
			metaBefore: snapMetaBefore,
			metaAfter: snapMetaAfter,
			progress: snapProgress,
			result: snapResult,
			idbGone: snapIdbGone,
			opfsPresent: snapOpfsPresent,
			restoredState,
			restoredFile: restoredRead.stdout,
		};

		// Basic migration of a normal IDB storage, progress, export and one-way guard.
		const workMetaBefore = await makeIdb("mig-work", "/data/migrate.txt", "migrate-me");
		const workProgress = [];
		const workResult = await mod.migrateStorage("mig-work", {
			onProgress: (p) => workProgress.push(p),
		});
		out.work = {
			metaBefore: workMetaBefore,
			metaAfter: metaOf("mig-work"),
			progress: workProgress,
			result: workResult,
			list: (await mod.listStorages()).find((entry) => entry.name === "mig-work"),
			read: await readFile("mig-work", "/data/migrate.txt"),
			header: (await blobHeader(await mod.exportStorage("mig-work"))).header,
			idbGone: !(await idbNames()).includes(
				"kwdisk:nocket.mig-work-" + workMetaBefore.diskVersion,
			),
			opfsPresent: (await opfsNames()).includes("nocket.mig-work-" + workMetaBefore.diskVersion),
		};
		out.again = await errorOf(mod.migrateStorage("mig-work"));

		// In-use, missing, and corrupt source errors.
		const busy = await mod.Machine.boot({ storage: { name: "busy-mig" } });
		try {
			out.inUse = await errorOf(mod.migrateStorage("busy-mig"));
		} finally {
			await busy.stop();
		}
		out.missing = await errorOf(mod.migrateStorage("never-existed"));
		localStorage.setItem(
			"nocket:storage:corrupt-mig",
			JSON.stringify({
				version: 2,
				name: "corrupt-mig",
				base: "base",
				template: "@nocket/base",
				createdAt: new Date().toISOString(),
				backend: "idb",
				diskName: "nocket.corrupt-mig",
				diskVersion: "v1@3333333333333333",
			}),
		);
		out.corrupt = await errorOf(mod.migrateStorage("corrupt-mig"));
		await mod.removeStorage("corrupt-mig");

		// Quota rejection leaves the IDB storage untouched and usable.
		const quotaMetaBefore = await makeIdb("quota-mig", "/data/quota.txt", "quota-safe");
		const restoreQuota = patchEstimate({ quota: 1024, usage: 0 });
		try {
			out.quota = await errorOf(mod.migrateStorage("quota-mig"));
		} finally {
			restoreQuota();
		}
		out.quotaIntact = {
			metaSame:
				localStorage.getItem("nocket:storage:quota-mig") ===
				JSON.stringify(quotaMetaBefore) + "\\n",
			idbPresent: (await idbNames()).includes(
				"kwdisk:nocket.quota-mig-" + quotaMetaBefore.diskVersion,
			),
			opfsPresent: (await opfsNames()).some((name) => name.startsWith("nocket.quota-mig-")),
			read: await readFile("quota-mig", "/data/quota.txt"),
		};

		// OPFS write failure cleans the partial target and leaves IDB/meta intact.
		const writeMetaBefore = await makeIdb("write-mig", "/data/write.txt", "write-safe");
		const fileProto = FileSystemFileHandle.prototype;
		const writableDescriptor = Object.getOwnPropertyDescriptor(fileProto, "createWritable");
		let patchedWritable = false;
		try {
			const originalWritable = fileProto.createWritable;
			Object.defineProperty(fileProto, "createWritable", {
				value: function (...args) {
					if (this.name === "e0" || this.name === "meta") {
						throw new Error("simulated OPFS failure");
					}
					return originalWritable.apply(this, args);
				},
				configurable: true,
				writable: true,
			});
			patchedWritable = true;
			out.writeFail = await errorOf(mod.migrateStorage("write-mig"));
		} finally {
			if (patchedWritable && writableDescriptor !== undefined) {
				Object.defineProperty(fileProto, "createWritable", writableDescriptor);
			} else if (patchedWritable) {
				delete fileProto.createWritable;
			}
		}
		out.writeFailIntact = {
			metaSame:
				localStorage.getItem("nocket:storage:write-mig") ===
				JSON.stringify(writeMetaBefore) + "\\n",
			opfsDirs: (await opfsNames()).filter((name) => name.startsWith("nocket.write-mig-")),
			idbPresent: (await idbNames()).includes(
				"kwdisk:nocket.write-mig-" + writeMetaBefore.diskVersion,
			),
			read: await readFile("write-mig", "/data/write.txt"),
		};

		// Stale OPFS data for the same disk id is replaced cleanly by migration.
		const staleMeta = await makeIdb("stale-mig", "/data/stale.txt", "stale-safe");
		const staleDirName = "nocket.stale-mig-" + staleMeta.diskVersion;
		const root = await navigator.storage.getDirectory();
		const kw = await root.getDirectoryHandle("kwdisk", { create: false });
		const staleDir = await kw.getDirectoryHandle(staleDirName, { create: true });
		const staleFile = await staleDir.getFileHandle("junk", { create: true });
		const staleWriter = await staleFile.createWritable();
		await staleWriter.write(new TextEncoder().encode("junk"));
		await staleWriter.close();
		out.staleResult = await mod.migrateStorage("stale-mig");
		out.stale = {
			header: (await blobHeader(await mod.exportStorage("stale-mig"))).header,
			read: await readFile("stale-mig", "/data/stale.txt"),
			files: await (async () => {
				const dir = await kw.getDirectoryHandle(staleDirName, { create: false });
				const names = [];
				for await (const name of dir.keys()) names.push(name);
				return names.sort();
			})(),
		};

		// Boot-time migration behind the explicit migrateToOpfs option.
		const autoMetaBefore = await makeIdb("auto-mig", "/data/auto.txt", "auto-migrate");
		const bootEvents = [];
		const AutoMachine = mod.createWebNocket({
			transport: "worker",
			migrateToOpfs: true,
			onStorageMigrationProgress: (p) => bootEvents.push(p),
		}).Machine;
		const autoVm = await AutoMachine.boot({ storage: { name: "auto-mig" } });
		let autoFile;
		try {
			autoFile = (await autoVm.exec("cat", ["/data/auto.txt"])).stdout;
		} finally {
			await autoVm.stop();
		}
		const autoMetaAfter = metaOf("auto-mig");
		const secondEvents = [];
		const AutoMachine2 = mod.createWebNocket({
			transport: "worker",
			migrateToOpfs: true,
			onStorageMigrationProgress: (p) => secondEvents.push(p),
		}).Machine;
		const autoVm2 = await AutoMachine2.boot({ storage: { name: "auto-mig" } });
		try {
			out.autoSecondFile = (await autoVm2.exec("cat", ["/data/auto.txt"])).stdout;
		} finally {
			await autoVm2.stop();
		}
		out.bootMigration = {
			metaBefore: autoMetaBefore,
			metaAfter: autoMetaAfter,
			events: bootEvents,
			secondEvents,
			file: autoFile,
		};
		// storageBackend selects new storages; existing IDB stays IDB unless migrateToOpfs is set.
		const prefBefore = await makeIdb("pref-idb", "/data/pref.txt", "pref-content");
		const PrefMachine = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const prefExisting = await PrefMachine.boot({ storage: { name: "pref-idb" } });
		let prefExistingMeta;
		try {
			prefExistingMeta = {
				meta: metaOf("pref-idb"),
				file: (await prefExisting.exec("cat", ["/data/pref.txt"])).stdout,
			};
		} finally {
			await prefExisting.stop();
		}
		const prefNew = await PrefMachine.boot({ storage: { name: "pref-opfs" } });
		let prefNewMeta;
		try {
			prefNewMeta = metaOf("pref-opfs");
		} finally {
			await prefNew.stop();
		}
		out.preference = { before: prefBefore, existing: prefExistingMeta, fresh: prefNewMeta };

		// Custom net + bootstrap migration is rejected before touching the IDB storage.
		const netMetaBefore = await makeIdb("net-mig", "/data/net.txt", "net-safe");
		const NetAuto = mod.createWebNocket({ transport: "worker", migrateToOpfs: true }).Machine;
		out.netMigration = await errorOf(
			NetAuto.boot({
				net: mod.wispBackend("ws://127.0.0.1:9"),
				policy: { allow: ["example.com"] },
				storage: { name: "net-mig" },
			}),
		);
		out.netIntact = {
			metaSame:
				localStorage.getItem("nocket:storage:net-mig") === JSON.stringify(netMetaBefore) + "\\n",
			idbPresent: (await idbNames()).includes(
				"kwdisk:nocket.net-mig-" + netMetaBefore.diskVersion,
			),
			opfsDirs: (await opfsNames()).filter((name) => name.startsWith("nocket.net-mig-")),
			read: await readFile("net-mig", "/data/net.txt"),
		};

		// Legacy v1 metadata/disk migration preserves legacy disk id/version and snapshots.
		await makeIdb("legacy-mig-src", "/data/legacy-mig.txt", "legacy-migrate");
		const legacySrcMeta = metaOf("legacy-mig-src");
		const openDb = (name) => new Promise((resolve, reject) => {
			const request = indexedDB.open(name, 1);
			request.onupgradeneeded = () => {
				request.result.createObjectStore("blocks");
				request.result.createObjectStore("meta");
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const reqValue = (request) => new Promise((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const srcDb = await openDb("kwdisk:nocket.legacy-mig-src-" + legacySrcMeta.diskVersion);
		const srcTx = srcDb.transaction(["blocks", "meta"], "readonly");
		const [keys, vals, identity, initialized, uid, gen] = await Promise.all([
			reqValue(srcTx.objectStore("blocks").getAllKeys()),
			reqValue(srcTx.objectStore("blocks").getAll()),
			reqValue(srcTx.objectStore("meta").get("identity")),
			reqValue(srcTx.objectStore("meta").get("initialized")),
			reqValue(srcTx.objectStore("meta").get("uid")),
			reqValue(srcTx.objectStore("meta").get("gen")),
		]);
		const size = /size=(\\d+) bs=4096/.exec(identity)[1];
		srcDb.close();
		const legacyDb = await openDb("kwdisk:nocket.legacy-mig-v1");
		const legacyTx = legacyDb.transaction(["blocks", "meta"], "readwrite");
		for (let index = 0; index < keys.length; index++) {
			legacyTx.objectStore("blocks").put(vals[index], keys[index]);
		}
		legacyTx.objectStore("meta").put("nocket.legacy-mig-v1 size=" + size + " bs=4096", "identity");
		legacyTx.objectStore("meta").put(Boolean(initialized), "initialized");
		if (uid !== undefined) legacyTx.objectStore("meta").put(uid, "uid");
		if (typeof gen === "number") legacyTx.objectStore("meta").put(gen, "gen");
		await new Promise((resolve, reject) => {
			legacyTx.oncomplete = () => resolve();
			legacyTx.onerror = () => reject(legacyTx.error);
		});
		legacyDb.close();
		localStorage.setItem(
			"nocket:storage:legacy-mig",
			JSON.stringify({
				version: 1,
				name: "legacy-mig",
				base: "base",
				template: "@nocket/base",
				createdAt: new Date().toISOString(),
			}),
		);
		const legacyVm = await mod.Machine.boot({ storage: { name: "legacy-mig" } });
		await legacyVm.exec("true");
		const legacySnap = await legacyVm.snapshot();
		const legacyProgress = [];
		const legacyResult = await mod.migrateStorage("legacy-mig", {
			onProgress: (p) => legacyProgress.push(p),
		});
		const legacyMetaAfter = metaOf("legacy-mig");
		await legacyVm.restore(legacySnap);
		const legacyRestored = await legacyVm.exec("cat", ["/data/legacy-mig.txt"]);
		await legacyVm.stop();
		out.legacyMigration = {
			result: legacyResult,
			metaAfter: legacyMetaAfter,
			progress: legacyProgress,
			restoredFile: legacyRestored.stdout,
			opfsPresent: (await opfsNames()).includes("nocket.legacy-mig-v1"),
			idbGone: !(await idbNames()).includes("kwdisk:nocket.legacy-mig-v1"),
		};
		out.legacyMigratedRead = await readFile("legacy-mig", "/data/legacy-mig.txt");

		// Inline runtime cannot migrate (OPFS requires the worker transport).
		const inlineMetaBefore = await makeIdb("inline-mig", "/data/inline.txt", "inline-safe");
		const InlineAuto = mod.createWebNocket({ transport: "inline", migrateToOpfs: true }).Machine;
		out.inlineMigration = await errorOf(
			InlineAuto.boot({ storage: { name: "inline-mig" } }),
		);
		out.inlineIntact = {
			metaSame:
				localStorage.getItem("nocket:storage:inline-mig") ===
				JSON.stringify(inlineMetaBefore) + "\\n",
			opfsDirs: (await opfsNames()).filter((name) => name.startsWith("nocket.inline-mig-")),
			idbPresent: (await idbNames()).includes(
				"kwdisk:nocket.inline-mig-" + inlineMetaBefore.diskVersion,
			),
			read: await readFile("inline-mig", "/data/inline.txt"),
		};

		// Cleanup all storages created by this section.
		for (const name of [
			"snap-mig",
			"mig-work",
			"busy-mig",
			"quota-mig",
			"write-mig",
			"stale-mig",
			"auto-mig",
			"pref-idb",
			"pref-opfs",
			"net-mig",
			"legacy-mig",
			"legacy-mig-src",
			"inline-mig",
		]) {
			await mod.removeStorage(name).catch(() => undefined);
		}
		out.finalDirs = await opfsNames();
		out.finalDbs = await idbNames();
		return out;
	})()`);

	const snap = migration.snapshotMigration;
	assert.equal(snap.metaBefore.backend, "idb");
	assert.equal(snap.metaAfter.backend, "opfs");
	assert.equal(snap.metaAfter.version, 2);
	assert.equal(snap.metaAfter.diskName, snap.metaBefore.diskName);
	assert.equal(snap.metaAfter.diskVersion, snap.metaBefore.diskVersion);
	assert.equal(snap.result.from, "idb");
	assert.equal(snap.result.to, "opfs");
	assert.equal(snap.result.diskVersion, snap.metaBefore.diskVersion);
	assert.ok(snap.result.blocks > 0);
	assert.ok(snap.result.bytes > 0);
	assert.match(snap.result.uid, /^[0-9a-f]{32}$/);
	assert.ok(Number.isInteger(snap.result.gen) && snap.result.gen >= 0);
	assert.equal(snap.idbGone, true);
	assert.equal(snap.opfsPresent, true);
	assert.ok(snap.progress.length >= 2);
	assert.equal(snap.progress[0].name, "snap-mig");
	assert.equal(snap.progress[0].done, 0);
	assert.ok(snap.progress[0].total > 0);
	assert.equal(snap.progress[snap.progress.length - 1].done, snap.progress[0].total);
	for (let index = 1; index < snap.progress.length; index++) {
		assert.ok(snap.progress[index].done >= snap.progress[index - 1].done);
		assert.equal(snap.progress[index].total, snap.progress[0].total);
	}
	assert.equal(snap.restoredState, "running");
	assert.equal(snap.restoredFile, "snapshot-before\n");

	const work = migration.work;
	assert.equal(work.metaBefore.backend, "idb");
	assert.equal(work.metaAfter.backend, "opfs");
	assert.equal(work.metaAfter.diskVersion, work.metaBefore.diskVersion);
	assert.equal(work.result.diskVersion, work.metaBefore.diskVersion);
	assert.ok(work.progress.length >= 2);
	assert.equal(work.list.status, "ready");
	assert.equal(work.list.backend, "opfs");
	assert.deepEqual(work.read, { file: "migrate-me\n", transport: "messages" });
	assert.equal(work.header.name, "mig-work");
	assert.equal(work.idbGone, true);
	assert.equal(work.opfsPresent, true);
	assert.equal(migration.again.code, "E_STORAGE");
	assert.match(migration.again.message, /already uses OPFS/);
	assert.equal(migration.inUse.code, "E_STORAGE");
	assert.match(migration.inUse.message, /in use by another tab or machine/);
	assert.equal(migration.missing.code, "E_STORAGE");
	assert.match(migration.missing.message, /does not exist/);
	assert.equal(migration.corrupt.code, "E_STORAGE");
	assert.match(migration.corrupt.message, /missing its disk/);
	assert.equal(migration.quota.code, "E_STORAGE");
	assert.match(migration.quota.message, /quota/i);
	assert.match(migration.quota.hint, /left untouched/);
	assert.deepEqual(migration.quotaIntact, {
		metaSame: true,
		idbPresent: true,
		opfsPresent: false,
		read: { file: "quota-safe\n", transport: "messages" },
	});
	assert.equal(migration.writeFail.code, "E_STORAGE");
	assert.match(migration.writeFail.message, /simulated OPFS failure/);
	assert.deepEqual(migration.writeFailIntact, {
		metaSame: true,
		opfsDirs: [],
		idbPresent: true,
		read: { file: "write-safe\n", transport: "messages" },
	});
	assert.match(migration.staleResult.diskVersion, /^v1@[0-9a-f]{16}$/);
	assert.equal(migration.stale.header.name, "stale-mig");
	assert.ok(migration.stale.files.includes("meta"));
	assert.ok(migration.stale.files.includes("e0"));
	assert.equal(migration.stale.files.includes("junk"), false);
	assert.ok(migration.stale.files.every((name) => name === "meta" || /^e\d+$/.test(name)));
	assert.equal(migration.stale.read.file, "stale-safe\n");

	const bootMig = migration.bootMigration;
	assert.equal(bootMig.metaBefore.backend, "idb");
	assert.equal(bootMig.metaAfter.backend, "opfs");
	assert.equal(bootMig.metaAfter.diskVersion, bootMig.metaBefore.diskVersion);
	assert.equal(bootMig.file, "auto-migrate\n");
	assert.ok(bootMig.events.length >= 2);
	assert.equal(bootMig.events[0].name, "auto-mig");
	assert.deepEqual(bootMig.secondEvents, []);
	assert.equal(migration.autoSecondFile, "auto-migrate\n");
	assert.equal(migration.preference.before.backend, "idb");
	assert.equal(migration.preference.existing.meta.backend, "idb");
	assert.equal(
		migration.preference.existing.meta.diskVersion,
		migration.preference.before.diskVersion,
	);
	assert.equal(migration.preference.existing.file, "pref-content\n");
	assert.equal(migration.preference.fresh.backend, "opfs");
	assert.equal(migration.netMigration.code, "E_UNSUPPORTED");
	assert.match(
		migration.netMigration.message,
		/cannot migrate storage .* to OPFS|custom network backends|Web Worker transport/,
	);
	assert.match(migration.netMigration.hint, /custom net|storageBackend: "idb"/);
	assert.deepEqual(migration.netIntact, {
		metaSame: true,
		idbPresent: true,
		opfsDirs: [],
		read: { file: "net-safe\n", transport: "messages" },
	});
	const legacyMig = migration.legacyMigration;
	assert.equal(legacyMig.result.diskVersion, "v1");
	assert.equal(legacyMig.metaAfter.version, 2);
	assert.equal(legacyMig.metaAfter.backend, "opfs");
	assert.equal(legacyMig.metaAfter.diskVersion, "v1");
	assert.ok(legacyMig.progress.length >= 2);
	assert.equal(legacyMig.restoredFile, "legacy-migrate\n");
	assert.equal(legacyMig.opfsPresent, true);
	assert.equal(legacyMig.idbGone, true);
	assert.deepEqual(migration.legacyMigratedRead, {
		file: "legacy-migrate\n",
		transport: "messages",
	});
	assert.equal(migration.inlineMigration.code, "E_UNSUPPORTED");
	assert.match(migration.inlineMigration.message, /Web Worker transport|Web Worker/);
	assert.match(migration.inlineMigration.hint, /storageBackend: "idb"|worker/i);
	assert.deepEqual(migration.inlineIntact, {
		metaSame: true,
		opfsDirs: [],
		idbPresent: true,
		read: { file: "inline-safe\n", transport: "messages" },
	});
	assert.deepEqual(migration.finalDirs, []);
	assert.deepEqual(migration.finalDbs, []);

	// -----------------------------------------------------------------------
	// Cross-runtime archive parity: browser OPFS <-> Node sparse disk
	// -----------------------------------------------------------------------
	const browserArchive = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		const OpfsMachine = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const vm = await OpfsMachine.boot({ storage: { name: "parity-opfs" } });
		try {
			await vm.exec("sh", ["-c", 'printf "%s\\n" "$1" > /data/parity.txt', "test", "from-opfs-to-node"]);
		} finally {
			await vm.stop();
		}
		const blob = await mod.exportStorage("parity-opfs");
		const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
		const meta = metaOf("parity-opfs");
		await mod.removeStorage("parity-opfs");
		return { bytes, meta };
	})()`);
	assert.equal(browserArchive.meta.backend, "opfs");
	const parityDir = await mkdtemp(join(tmpdir(), "nocket-opfs-parity-"));
	let nodeArchive;
	try {
		const cacheDir = join(parityDir, "cache");
		const fromBrowser = join(parityDir, "from-browser.nocket");
		await writeFile(fromBrowser, Buffer.from(browserArchive.bytes));
		const nodeImport = await nodeImportStorage(fromBrowser, { cacheDir, name: "from-opfs" });
		assert.equal(nodeImport.name, "from-opfs");
		const { Machine: NodeMachine } = createNode({ cacheDir });
		const nodeRead = await NodeMachine.boot({ storage: { name: "from-opfs" } });
		let nodeFile;
		try {
			nodeFile = (await nodeRead.exec("cat", ["/data/parity.txt"])).stdout;
		} finally {
			await nodeRead.stop();
		}
		assert.equal(nodeFile, "from-opfs-to-node\n");

		const nodeWrite = await NodeMachine.boot({ storage: { name: "from-node" } });
		try {
			await nodeWrite.exec("sh", [
				"-c",
				'printf "%s\\n" "$1" > /data/parity.txt',
				"test",
				"from-node-to-opfs",
			]);
		} finally {
			await nodeWrite.stop();
		}
		const nodeFileOut = join(parityDir, "from-node.nocket");
		await nodeExportStorage("from-node", nodeFileOut, { cacheDir });
		nodeArchive = Array.from(await readFile(nodeFileOut));
		await nodeRemoveStorage("from-opfs", { cacheDir });
		await nodeRemoveStorage("from-node", { cacheDir });
	} finally {
		await rm(parityDir, { recursive: true, force: true });
	}
	const parityBack = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		const result = await mod.importStorage(new Uint8Array(${JSON.stringify(nodeArchive)}), {
			name: "parity-from-node",
			backend: "opfs",
		});
		const meta = metaOf("parity-from-node");
		const vm = await mod.Machine.boot({ storage: { name: "parity-from-node" } });
		let file;
		let transport;
		try {
			file = (await vm.exec("cat", ["/data/parity.txt"])).stdout;
			transport = vm.info.transport;
		} finally {
			await vm.stop();
		}
		await mod.removeStorage("parity-from-node");
		return { result, meta, file, transport, dirs: await opfsNames() };
	})()`);
	assert.equal(parityBack.result.backend, "opfs");
	assert.equal(parityBack.meta.backend, "opfs");
	assert.equal(parityBack.transport, "messages");
	assert.equal(parityBack.file, "from-node-to-opfs\n");
	assert.deepEqual(parityBack.dirs, []);

	// -----------------------------------------------------------------------
	// IDB vs OPFS storage workload + Alpine OPFS storage sanity
	// -----------------------------------------------------------------------
	const perf = await page.evaluate(`(async () => {
		${PAGE_HELPERS}
		const mod = await load();
		const measure = async (backend, name) => {
			const Machine = mod.createWebNocket({ transport: "worker", storageBackend: backend }).Machine;
			const started = performance.now();
			const vm = await Machine.boot({ storage: { name } });
			const bootMs = Math.round(performance.now() - started);
			try {
				let mark = performance.now();
				const write = await vm.exec("sh", [
					"-c",
					"dd if=/dev/zero of=/data/blob bs=4096 count=1024 2>/dev/null && sync",
				]);
				const writeMs = Math.round(performance.now() - mark);
				const size = await vm.exec("sh", ["-c", "wc -c < /data/blob"]);
				mark = performance.now();
				const read = await vm.exec("sh", [
					"-c",
					"dd if=/data/blob of=/dev/null bs=4096 2>/dev/null",
				]);
				const readMs = Math.round(performance.now() - mark);
				return {
					backend,
					transport: vm.info.transport,
					bootMs,
					writeMs,
					readMs,
					writeExit: write.exitCode,
					readExit: read.exitCode,
					size: size.stdout.trim(),
				};
			} finally {
				await vm.stop();
			}
		};
		const idb = await measure("idb", "perf-idb");
		await mod.removeStorage("perf-idb");
		const opfs = await measure("opfs", "perf-opfs");
		await mod.removeStorage("perf-opfs");

		const AlpineOpfs = mod.createWebNocket({ transport: "worker", storageBackend: "opfs" }).Machine;
		const started = performance.now();
		const alpine = await AlpineOpfs.boot({
			template: "@nocket/alpine",
			storage: { name: "perf-alpine-opfs" },
		});
		const alpineBootMs = Math.round(performance.now() - started);
		let alpineResult;
		try {
			await alpine.exec("sh", ["-c", 'printf "%s\\n" "$1" > /home/user/opfs.txt', "test", "alpine-opfs"]);
			alpineResult = {
				transport: alpine.info.transport,
				bootMs: alpineBootMs,
				read: (await alpine.exec("cat", ["/home/user/opfs.txt"])).stdout,
				meta: metaOf("perf-alpine-opfs"),
			};
		} finally {
			await alpine.stop();
		}
		await mod.removeStorage("perf-alpine-opfs");
		return { idb, opfs, alpine: alpineResult, dirs: await opfsNames(), dbs: await idbNames() };
	})()`);
	assert.equal(perf.idb.transport, "messages");
	assert.equal(perf.opfs.transport, "messages");
	assert.equal(perf.idb.writeExit, 0);
	assert.equal(perf.idb.readExit, 0);
	assert.equal(perf.opfs.writeExit, 0);
	assert.equal(perf.opfs.readExit, 0);
	assert.equal(perf.idb.size, "4194304");
	assert.equal(perf.opfs.size, "4194304");
	assert.equal(perf.alpine.transport, "messages");
	assert.equal(perf.alpine.read, "alpine-opfs\n");
	assert.equal(perf.alpine.meta.backend, "opfs");
	assert.deepEqual(perf.dirs, []);
	assert.deepEqual(perf.dbs, []);

	assert.deepEqual(pageErrors, [], `browser errors (${target}): ${pageErrors.join(" | ")}`);
	return {
		version: basic.info.version,
		engine: basic.info.engine,
		exportBytes: basic.export.size,
		storagePerf: {
			idb: { bootMs: perf.idb.bootMs, writeMs: perf.idb.writeMs, readMs: perf.idb.readMs },
			opfs: { bootMs: perf.opfs.bootMs, writeMs: perf.opfs.writeMs, readMs: perf.opfs.readMs },
			alpineOpfsBootMs: perf.alpine.bootMs,
		},
	};
}

const targets = resolveBrowserTargets();
let failed = false;
try {
	for (const target of targets) {
		const launched = await launchPersistentContext(target);
		try {
			const summary = await runSuite(launched.context, target);
			console.log(`opfs test passed (${target}):`, JSON.stringify(summary));
		} catch (error) {
			failed = true;
			console.error(`opfs test failed (${target}):`, error);
		} finally {
			await launched.close();
		}
	}
	// WebKit's ephemeral context models private browsing where OPFS is refused.
	if (targets.includes("webkit")) {
		const browser = await launchBrowser("webkit");
		try {
			const context = await browser.newContext();
			const page = await context.newPage();
			await page.goto(baseUrl);
			const privateLike = await page.evaluate(`(async () => {
				${PAGE_HELPERS}
				const out = {};
				const mod = await load();
				try {
					await navigator.storage.getDirectory();
					out.rawOpfsError = null;
				} catch (error) {
					out.rawOpfsError = { name: error?.name ?? null, message: String(error?.message ?? error) };
				}
				// Default IDB storage still works in a private-like context.
				const idb = await mod.Machine.boot({ storage: { name: "private-idb" } });
				try {
					await idb.exec("sh", ["-c", "echo private-idb > /data/note.txt"]);
					out.idb = { transport: idb.info.transport, file: (await idb.exec("cat", ["/data/note.txt"])).stdout };
				} finally {
					await idb.stop();
				}
				const privateMeta = localStorage.getItem("nocket:storage:private-idb");
				// Boot-time migration must fail cleanly and leave the IDB storage usable.
				const MigrateMachine = mod.createWebNocket({ migrateToOpfs: true }).Machine;
				out.migrate = await errorOf(MigrateMachine.boot({ storage: { name: "private-idb" } }));
				const checkIdb = await mod.Machine.boot({ storage: { name: "private-idb" } });
				try {
					out.migrateIntact = {
						metaSame: localStorage.getItem("nocket:storage:private-idb") === privateMeta,
						file: (await checkIdb.exec("cat", ["/data/note.txt"])).stdout,
					};
				} finally {
					await checkIdb.stop();
				}
				// Explicit OPFS opt-in fails cleanly before creating metadata/disk.
				const OpfsMachine = mod.createWebNocket({ storageBackend: "opfs" }).Machine;
				out.opfsError = await errorOf(OpfsMachine.boot({ storage: { name: "private-opfs" } }));
				out.importOpfs = await errorOf(
					mod.importStorage(await mod.exportStorage("private-idb"), {
						name: "private-import-opfs",
						backend: "opfs",
					}),
				);
				out.leftovers = {
					meta: localStorage.getItem("nocket:storage:private-opfs"),
					importMeta: localStorage.getItem("nocket:storage:private-import-opfs"),
					dbs: (await idbNames()).filter((name) => name.includes("private-opfs") || name.includes("private-import-opfs")),
				};
				// Removing a recorded OPFS storage where OPFS is unavailable fails cleanly
				// and keeps metadata for a later capable context.
				localStorage.setItem(
					"nocket:storage:private-remove-opfs",
					JSON.stringify({
						version: 2,
						name: "private-remove-opfs",
						base: "base",
						template: "@nocket/base",
						createdAt: new Date().toISOString(),
						backend: "opfs",
						diskName: "nocket.private-remove-opfs",
						diskVersion: "v1@4444444444444444",
					}),
				);
				out.removeOpfs = await errorOf(mod.removeStorage("private-remove-opfs"));
				out.removeMetaKept = localStorage.getItem("nocket:storage:private-remove-opfs") !== null;
				localStorage.removeItem("nocket:storage:private-remove-opfs");
				await mod.removeStorage("private-idb");
				return out;
			})()`);
			assert.ok(privateLike.rawOpfsError !== null, "WebKit ephemeral context must refuse OPFS");
			assert.ok(privateLike.rawOpfsError.message.length > 0);
			assert.deepEqual(privateLike.idb, { transport: "messages", file: "private-idb\n" });
			assert.equal(privateLike.migrate?.code, "E_UNSUPPORTED");
			assert.match(privateLike.migrate?.message ?? "", /OPFS storage/);
			assert.match(privateLike.migrate?.hint ?? "", /storageBackend: "idb"/);
			assert.deepEqual(privateLike.migrateIntact, { metaSame: true, file: "private-idb\n" });
			assert.equal(privateLike.opfsError?.code, "E_UNSUPPORTED");
			assert.match(privateLike.opfsError?.message ?? "", /OPFS storage/);
			assert.match(privateLike.opfsError?.hint ?? "", /storageBackend: "idb"/);
			assert.equal(privateLike.importOpfs?.code, "E_UNSUPPORTED");
			assert.match(privateLike.importOpfs?.hint ?? "", /storageBackend: "idb"/);
			assert.deepEqual(privateLike.leftovers, {
				meta: null,
				importMeta: null,
				dbs: [],
			});
			assert.equal(privateLike.removeOpfs?.code, "E_UNSUPPORTED");
			assert.match(privateLike.removeOpfs?.message ?? "", /OPFS is not available/);
			assert.match(privateLike.removeOpfs?.hint ?? "", /site data/);
			assert.equal(privateLike.removeMetaKept, true);
			console.log(`opfs private-like fallback passed (webkit):`, JSON.stringify({ opfs: false }));
			await context.close();
		} catch (error) {
			failed = true;
			console.error("opfs private-like test failed (webkit):", error);
		} finally {
			await browser.close();
		}
	}
} finally {
	await new Promise((resolve) => server.close(resolve));
}
if (failed) {
	process.exitCode = 1;
}
