// Browser integration test for @nocket/web: static bundle checks plus a real
// browser run (Chrome/Chromium, Firefox, WebKit) of the built machine,
// persistent storage and the bundled Alpine image.
// Usage: node test/browser.test.mjs (NOCKET_BROWSER=all for every engine)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import webPackage from "../package.json" with { type: "json" };
import { launchBrowser, resolveBrowserTargets } from "./browser-launch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const ALPINE_SHA256 = "562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc";

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const require = createRequire(import.meta.url);
const engineRoot = dirname(require.resolve("unkernel/package.json"));
const engineVersion = JSON.parse(readFileSync(join(engineRoot, "package.json"), "utf8")).version;

// ---------------------------------------------------------------------------
// Static checks on the bundle (no browser needed)
// ---------------------------------------------------------------------------
const indexFile = join(dist, "index.mjs");
assert.ok(existsSync(indexFile), "dist/index.mjs must be built first (bun run build)");
assert.ok(existsSync(join(dist, "index.d.mts")), "dist/index.d.mts must exist");
const dts = readFileSync(join(dist, "index.d.mts"), "utf8");
assert.match(dts, /export declare const Machine/);
assert.match(dts, /MachineError/);

const importSpecifiers = new Set();
for (const file of readdirSync(dist).filter((name) => name.endsWith(".mjs"))) {
	const source = readFileSync(join(dist, file), "utf8");
	for (const match of source.matchAll(
		/(?:^|[;\n])\s*(?:import|export)\s+[^;\n]*?from\s*["']([^"']+)["']/g,
	)) {
		importSpecifiers.add(match[1]);
	}
	for (const match of source.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g)) {
		importSpecifiers.add(match[1]);
	}
}
for (const specifier of importSpecifiers) {
	assert.ok(
		specifier.startsWith("./"),
		`bundle import must be relative, got ${JSON.stringify(specifier)}`,
	);
}
const indexSource = readFileSync(indexFile, "utf8");
assert.ok(
	indexSource.includes('new URL("./unkernel.wasm", import.meta.url)'),
	"bundle must resolve unkernel.wasm next to itself",
);
assert.ok(
	indexSource.includes('new URL("./alpine.erofs", import.meta.url)'),
	"bundle must resolve alpine.erofs next to itself",
);
assert.ok(indexSource.includes(ALPINE_SHA256), "bundle must carry the alpine image SHA-256");

const engineWasm = join(engineRoot, "dist", "unkernel.wasm");
const copiedWasm = join(dist, "unkernel.wasm");
assert.equal(
	sha256(copiedWasm),
	sha256(engineWasm),
	"dist/unkernel.wasm must match the pinned engine",
);
assert.ok(statSync(copiedWasm).size > 10 * 1024 * 1024);

const alpineSource = join(here, "..", "..", "..", "distros", `alpine-${engineVersion}.erofs`);
const copiedAlpine = join(dist, "alpine.erofs");
assert.equal(
	sha256(copiedAlpine),
	ALPINE_SHA256,
	"dist/alpine.erofs must match its pinned SHA-256",
);
assert.equal(
	sha256(copiedAlpine),
	sha256(alpineSource),
	"dist/alpine.erofs must match the repository distro image",
);

// ---------------------------------------------------------------------------
// Static server for dist/ with Range support + a blank fixture page
// ---------------------------------------------------------------------------
const MIME = {
	".mjs": "text/javascript; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".wasm": "application/wasm",
	".html": "text/html; charset=utf-8",
	".erofs": "application/octet-stream",
};
const FIXTURE_HTML =
	'<!doctype html><html><head><meta charset="utf-8"><title>nocket test</title></head><body></body></html>';
const FIXTURE_PAGES = new Map([
	[
		"/csp-none.html",
		{
			"content-security-policy":
				"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; connect-src 'self'",
		},
	],
	[
		"/csp-blob.html",
		{
			"content-security-policy":
				"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:; connect-src 'self'",
		},
	],
	[
		"/coi.html",
		{
			"cross-origin-opener-policy": "same-origin",
			"cross-origin-embedder-policy": "require-corp",
		},
	],
]);
const server = createServer((request, response) => {
	const url = new URL(request.url ?? "/", "http://localhost");
	if (url.pathname === "/" || FIXTURE_PAGES.has(url.pathname)) {
		response.writeHead(200, {
			"content-type": MIME[".html"],
			...(FIXTURE_PAGES.get(url.pathname) ?? {}),
		});
		response.end(FIXTURE_HTML);
		return;
	}
	if (url.pathname === "/favicon.ico") {
		response.writeHead(204);
		response.end();
		return;
	}
	const relative = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
	const file = join(dist, relative);
	if (!file.startsWith(dist + sep) || !existsSync(file) || !statSync(file).isFile()) {
		response.writeHead(404, { "content-type": "text/plain" });
		response.end("not found");
		return;
	}
	const size = statSync(file).size;
	const common = {
		"content-type": MIME[extname(file)] ?? "application/octet-stream",
		"cache-control": "no-store",
		"accept-ranges": "bytes",
		etag: `"${size}-${statSync(file).mtimeMs}"`,
		"last-modified": statSync(file).mtime.toUTCString(),
		"access-control-allow-origin": "*",
		"access-control-expose-headers":
			"Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified",
	};
	const range = request.headers.range;
	if (range !== undefined) {
		const match = /^bytes=(\d*)-(\d*)$/.exec(range);
		if (match === null || (match[1] === "" && match[2] === "")) {
			response.writeHead(416, { ...common, "content-range": `bytes */${size}` });
			response.end();
			return;
		}
		let start;
		let end;
		if (match[1] === "") {
			const suffix = Number(match[2]);
			start = Math.max(0, size - suffix);
			end = size - 1;
		} else {
			start = Number(match[1]);
			end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
		}
		if (
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start > end ||
			start >= size
		) {
			response.writeHead(416, { ...common, "content-range": `bytes */${size}` });
			response.end();
			return;
		}
		response.writeHead(206, {
			...common,
			"content-range": `bytes ${start}-${end}/${size}`,
			"content-length": end - start + 1,
		});
		if (request.method === "HEAD") {
			response.end();
			return;
		}
		createReadStream(file, { start, end }).pipe(response);
		return;
	}
	response.writeHead(200, { ...common, "content-length": size });
	if (request.method === "HEAD") {
		response.end();
		return;
	}
	createReadStream(file).pipe(response);
});

async function runSuite(browser, target) {
	const context = await browser.newContext();
	const page = await context.newPage();
	const pageErrors = [];
	const watchPage = (target, label) => {
		target.on("pageerror", (error) => pageErrors.push(`${label} pageerror: ${error.message}`));
		target.on("console", (message) => {
			if (message.type() === "error") {
				pageErrors.push(`${label} console.error: ${message.text()}`);
			}
		});
	};
	watchPage(page, "page1");
	await page.goto(baseUrl);

	// -----------------------------------------------------------------------
	// Ephemeral base machine, API shapes, snapshot/restore, errors
	// -----------------------------------------------------------------------
	const results = await page.evaluate(async () => {
		const out = {};
		const mod = await import("/index.mjs");
		out.exports = Object.keys(mod).sort();
		const {
			Machine,
			createWebNocket,
			MachineError,
			isMachineError,
			MemoryFs,
			wispBackend,
			OFFICIAL_TEMPLATES,
		} = mod;
		out.types = {
			machineErrorClass: typeof MachineError === "function",
			isMachineError: typeof isMachineError === "function",
			memoryFs: typeof MemoryFs === "function",
			wisp: typeof wispBackend === "function",
			createWebNocket: typeof createWebNocket === "function",
			officialTemplates: Array.isArray(OFFICIAL_TEMPLATES)
				? OFFICIAL_TEMPLATES.map((t) => t.name)
				: null,
		};
		const errorOf = async (promise) => {
			try {
				await promise;
				return null;
			} catch (error) {
				return {
					machine: isMachineError(error),
					code: error?.code ?? null,
					message: String(error?.message ?? error),
					hint: error?.hint ?? null,
				};
			}
		};
		const databases = async () =>
			typeof indexedDB.databases === "function"
				? (await indexedDB.databases()).map((entry) => entry.name ?? "")
				: [];

		const vm = await Machine.boot();
		out.info = vm.info;
		out.uname = await vm.exec("uname -s");
		out.args = await vm.exec("sh", ["-c", "echo out; echo err >&2; exit 5"]);
		out.missingBinary = await errorOf(vm.exec("definitely-not-a-command", []));
		out.shellMissing = await vm.exec("definitely-not-a-command");

		const proc = await vm.spawn("sh", ["-c", "echo out1; echo err1 >&2; exit 6"]);
		out.spawn = {
			stdout: await new Response(proc.stdout).text(),
			stderr: await new Response(proc.stderr).text(),
			exit: await proc.exited,
		};

		await vm.fs.write("/work/hello.txt", "from-host");
		out.fsRead = await vm.fs.readText("/work/hello.txt");
		out.fsList = await vm.fs.list("/work");
		await vm.syncMounts();
		out.guestCat = await vm.exec("cat /work/hello.txt");
		await vm.exec("echo from-guest > /work/g.txt");
		out.hostRead = await vm.fs.readText("/work/g.txt");
		out.fsOutside = await errorOf(vm.fs.read("/etc/os-release"));
		out.outputLimit = await errorOf(vm.exec("sh", ["-c", "yes"], { maxOutputBytes: 1024 }));

		await vm.exec("sh", ["-c", "echo keep > /tmp/keep.txt"]);
		const snap = await vm.snapshot();
		out.snapshot = {
			state: vm.state,
			memoryMiB: snap.memoryMiB,
			cpus: snap.cpus,
			fingerprint: typeof snap.fingerprint === "string" && snap.fingerprint.length > 0,
			bytes: snap.bytes instanceof Uint8Array ? snap.bytes.byteLength : -1,
		};
		out.execWhileStopped = await errorOf(vm.exec("echo nope"));
		await vm.restore(snap);
		out.afterRestore = {
			state: vm.state,
			keep: await vm.exec("cat /tmp/keep.txt"),
		};

		const endpoint = await vm.expose(8123);
		out.endpointUrl = endpoint.url ?? null;
		out.endpointFetch = await errorOf(endpoint.fetch("/"));
		await endpoint.close();
		out.endpointClosed = await errorOf(endpoint.fetch("/"));

		await vm.stop();
		out.stopped = vm.state;

		out.pythonNode = await errorOf(Machine.boot({ template: "python-node" }));
		out.ffmpeg = await errorOf(Machine.boot({ template: "ffmpeg" }));
		out.badOption = await errorOf(Machine.boot({ memoryMiB: 1 }));
		out.unknownTemplate = await errorOf(Machine.boot({ template: "nope" }));
		const aliasVm = await Machine.boot({ template: "@nocket/base" });
		out.aliasTemplate = aliasVm.info.template;
		await aliasVm.stop();

		// Explicit transports and a custom host mount through the worker.
		const inlineVm = await createWebNocket({ transport: "inline" }).Machine.boot({
			mounts: { "/mnt/extra": new MemoryFs({ "seed.txt": "seed-from-host\n" }) },
		});
		try {
			out.inlineTransport = inlineVm.info.transport;
			out.inlineMounts = inlineVm.info.mounts;
			out.inlineMountSeed = await inlineVm.exec("cat", ["/mnt/extra/seed.txt"]);
			await inlineVm.exec("sh", ["-c", "echo inline-guest > /mnt/extra/from-guest.txt"]);
			out.inlineMountGuest = await inlineVm.fs.readText("/mnt/extra/from-guest.txt");
		} finally {
			await inlineVm.stop();
		}

		const workerVm = await createWebNocket({ transport: "worker" }).Machine.boot({
			mounts: { "/mnt/extra": new MemoryFs({ "seed.txt": "seed-from-host\n" }) },
		});
		try {
			out.workerTransport = workerVm.info.transport;
			out.workerMounts = workerVm.info.mounts;
			out.workerMountSeed = await workerVm.exec("cat", ["/mnt/extra/seed.txt"]);
			await workerVm.exec("sh", ["-c", "echo worker-guest > /mnt/extra/from-guest.txt"]);
			out.workerMountGuest = await workerVm.fs.readText("/mnt/extra/from-guest.txt");
			await workerVm.fs.write("/mnt/extra/from-host.txt", "host->guest");
			await workerVm.syncMounts();
			out.workerMountHost = await workerVm.exec("cat", ["/mnt/extra/from-host.txt"]);

			// A real HTTP server inside the guest, fetched through the worker's
			// host-side vsock forwarder (Machine.expose()).
			await workerVm.exec("sh", [
				"-c",
				'while true; do { printf "HTTP/1.1 200 OK\\r\\nContent-Length: 12\\r\\nConnection: close\\r\\n\\r\\nworker-fetch"; } | nc -l -p 8123 >/dev/null 2>&1; done >/dev/null 2>&1 &',
			]);
			let guestReady = false;
			for (let attempt = 0; attempt < 30 && !guestReady; attempt++) {
				const probe = await workerVm.exec("wget", ["-qO-", "http://127.0.0.1:8123/"]);
				if (probe.exitCode === 0 && probe.stdout === "worker-fetch") {
					guestReady = true;
				} else {
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
			}
			out.guestServerReady = guestReady;
			const endpoint = await workerVm.expose(8123);
			try {
				const response = await endpoint.fetch("/");
				out.expose = {
					status: response.status,
					body: await response.text(),
					url: endpoint.url ?? null,
				};
			} finally {
				await endpoint.close();
			}
		} finally {
			await workerVm.stop();
		}

		// Without COOP/COEP the engine limits the worker kernel to one CPU.
		const cpuVm = await Machine.boot({ cpus: 2 });
		try {
			out.cpusWithoutIsolation = {
				requested: 2,
				actual: cpuVm.info.cpus,
				transport: cpuVm.info.transport,
			};
		} finally {
			await cpuVm.stop();
		}

		// Custom network backends/policies cannot cross into a worker; auto
		// keeps them working inline and explicit worker reports the limitation.
		const netVm = await Machine.boot({
			net: wispBackend("ws://127.0.0.1:9"),
			policy: { allow: ["example.com"] },
		});
		try {
			out.customNetInline = {
				transport: netVm.info.transport,
				network: netVm.info.network,
				uname: (await netVm.exec("uname -s")).stdout,
			};
		} finally {
			await netVm.stop();
		}
		out.customNetWorker = await errorOf(
			createWebNocket({ transport: "worker" }).Machine.boot({
				storage: { name: "net-worker-fail" },
				net: wispBackend("ws://127.0.0.1:9"),
				policy: { allow: ["example.com"] },
			}),
		);
		out.customNetLeftovers = {
			meta: localStorage.getItem("nocket:storage:net-worker-fail"),
			db: (await databases()).includes("kwdisk:nocket.net-worker-fail-v1"),
		};
		return out;
	});

	assert.ok(results.exports.includes("Machine"));
	assert.ok(results.exports.includes("MachineError"));
	assert.deepEqual(results.types, {
		machineErrorClass: true,
		isMachineError: true,
		memoryFs: true,
		wisp: true,
		createWebNocket: true,
		officialTemplates: ["@nocket/base", "@nocket/alpine"],
	});
	assert.deepEqual(results.info, {
		name: "nocket",
		version: webPackage.version,
		engine: engineVersion,
		template: "@nocket/base",
		memoryMiB: 512,
		cpus: 1,
		storage: "ephemeral",
		network: "off",
		state: "running",
		transport: "messages",
		mounts: ["/work"],
		supports: { storage: true, hostEndpoints: false },
	});
	assert.equal(results.uname.stdout, "Linux\n");
	assert.equal(results.uname.exitCode, 0);
	assert.deepEqual(results.args, { stdout: "out\n", stderr: "err\n", exitCode: 5, signal: null });
	assert.equal(results.missingBinary.machine, true);
	assert.equal(results.missingBinary.code, "E_NOT_FOUND");
	assert.match(results.missingBinary.hint ?? "", /apk add/);
	assert.equal(results.shellMissing.exitCode, 127);
	assert.deepEqual(results.spawn, {
		stdout: "out1\n",
		stderr: "err1\n",
		exit: { exitCode: 6, signal: null },
	});

	assert.equal(results.fsRead, "from-host");
	assert.deepEqual(results.fsList, [{ name: "hello.txt", type: "file" }]);
	assert.equal(results.guestCat.stdout, "from-host");
	assert.equal(results.hostRead, "from-guest\n");
	assert.equal(results.fsOutside.code, "E_PATH");
	assert.equal(results.outputLimit.machine, true);
	assert.equal(results.outputLimit.code, "E_IO");
	assert.match(results.outputLimit.hint ?? "", /maxOutputBytes/);

	assert.equal(results.snapshot.state, "stopped");
	assert.equal(results.snapshot.memoryMiB, 512);
	assert.equal(results.snapshot.cpus, 1);
	assert.equal(results.snapshot.fingerprint, true);
	assert.ok(results.snapshot.bytes > 1000);
	assert.equal(results.execWhileStopped.code, "E_OPTION");
	assert.equal(results.afterRestore.state, "running");
	assert.equal(results.afterRestore.keep.stdout, "keep\n");

	assert.equal(results.endpointUrl, null);
	assert.equal(results.endpointFetch.machine, true);
	assert.equal(results.endpointFetch.code, "E_NETWORK");
	assert.equal(results.endpointClosed.code, "E_OPTION");
	assert.equal(results.stopped, "stopped");

	assert.equal(results.pythonNode.machine, true);
	assert.equal(results.pythonNode.code, "E_TEMPLATE");
	assert.match(results.pythonNode.message, /not built in/);
	assert.match(
		results.pythonNode.hint ?? "",
		/\/etc\/kw-apk-enable.*sudo apk add python3 nodejs npm/,
	);
	assert.equal(results.ffmpeg.code, "E_TEMPLATE");
	assert.match(results.ffmpeg.hint ?? "", /\/etc\/kw-apk-enable.*sudo apk add ffmpeg/);
	assert.equal(results.badOption.code, "E_OPTION");
	assert.equal(results.unknownTemplate.code, "E_TEMPLATE");
	assert.match(results.unknownTemplate.hint ?? "", /@nocket\/base, @nocket\/alpine/);
	assert.equal(results.aliasTemplate, "@nocket/base");
	assert.equal(results.inlineTransport, "inline");
	assert.deepEqual(results.inlineMounts, ["/mnt/extra", "/work"]);
	assert.deepEqual(results.inlineMountSeed, {
		stdout: "seed-from-host\n",
		stderr: "",
		exitCode: 0,
		signal: null,
	});
	assert.equal(results.inlineMountGuest, "inline-guest\n");
	assert.equal(results.workerTransport, "messages");
	assert.deepEqual(results.workerMounts, ["/mnt/extra", "/work"]);
	assert.equal(results.workerMountSeed.stdout, "seed-from-host\n");
	assert.equal(results.workerMountGuest, "worker-guest\n");
	assert.equal(results.workerMountHost.stdout, "host->guest");
	assert.equal(results.guestServerReady, true);
	assert.deepEqual(results.expose, { status: 200, body: "worker-fetch", url: null });
	assert.deepEqual(results.cpusWithoutIsolation, {
		requested: 2,
		actual: 1,
		transport: "messages",
	});
	assert.deepEqual(results.customNetInline, {
		transport: "inline",
		network: "custom",
		uname: "Linux\n",
	});
	assert.equal(results.customNetWorker?.machine, true);
	assert.equal(results.customNetWorker?.code, "E_UNSUPPORTED");
	assert.match(results.customNetWorker?.message ?? "", /inline transport/);
	assert.match(results.customNetWorker?.hint ?? "", /transport: "inline"/);
	assert.deepEqual(results.customNetLeftovers, { meta: null, db: false });

	// -----------------------------------------------------------------------
	// Named IndexedDB storage: persistence, lock, resume, metadata errors
	// -----------------------------------------------------------------------
	const storage = await page.evaluate(async () => {
		const out = {};
		const { Machine, createWebNocket, isMachineError } = await import("/index.mjs");
		const InlineMachine = createWebNocket({ transport: "inline" }).Machine;
		const errorOf = async (promise) => {
			try {
				await promise;
				return null;
			} catch (error) {
				return {
					machine: isMachineError(error),
					code: error?.code ?? null,
					message: String(error?.message ?? error),
					hint: error?.hint ?? null,
				};
			}
		};
		const databases = async () =>
			typeof indexedDB.databases === "function"
				? (await indexedDB.databases()).map((entry) => entry.name ?? "")
				: [];

		const vm = await Machine.boot({ storage: { name: "web-store" } });
		out.info = vm.info;
		out.write = await vm.exec("sh", ["-c", "echo persist-1 > /data/note.txt"]);
		out.read = await vm.exec("cat /data/note.txt");
		out.sameTabLock = await errorOf(Machine.boot({ storage: { name: "web-store" } }));
		out.metaWhileRunning = localStorage.getItem("nocket:storage:web-store");
		out.databasesWhileRunning = await databases();
		await vm.stop();

		out.mismatch = await errorOf(
			Machine.boot({ template: { path: "/tmp/nope.erofs" }, storage: { name: "web-store" } }),
		);

		const resumed = await Machine.boot({ storage: { name: "web-store" } });
		out.resumedTemplate = resumed.info.template;
		out.resumedRead = await resumed.exec("cat /data/note.txt");
		await resumed.exec("sh", ["-c", "echo persist-2 >> /data/note.txt"]);
		await resumed.stop();

		const snapVm = await Machine.boot({ storage: { name: "snap-store" } });
		await snapVm.exec("sh", ["-c", "echo snap > /data/snap.txt"]);
		const snap = await snapVm.snapshot();
		out.snapState = snapVm.state;
		await snapVm.restore(snap);
		out.snapRead = await snapVm.exec("cat /data/snap.txt");
		await snapVm.stop();

		const persistVm = await Machine.boot({ template: "@nocket/base", storage: "persist" });
		out.persist = { storage: persistVm.info.storage, template: persistVm.info.template };
		await persistVm.exec("sh", ["-c", "echo base-persist > /data/base.txt"]);
		await persistVm.stop();
		const persistResume = await Machine.boot({ storage: "persist" });
		out.persistResume = {
			storage: persistResume.info.storage,
			template: persistResume.info.template,
			file: await persistResume.exec("cat /data/base.txt"),
		};
		await persistResume.stop();

		localStorage.setItem("nocket:storage:corrupt", "{not json");
		out.corrupt = await errorOf(Machine.boot({ storage: { name: "corrupt" } }));

		localStorage.setItem(
			"nocket:storage:invalid",
			JSON.stringify({
				version: 1,
				name: "invalid",
				base: "alpine",
				template: "@nocket/base",
				createdAt: new Date().toISOString(),
			}),
		);
		out.invalid = await errorOf(Machine.boot({ storage: { name: "invalid" } }));

		localStorage.setItem(
			"nocket:storage:missing",
			JSON.stringify({
				version: 1,
				name: "missing",
				base: "base",
				template: "@nocket/base",
				createdAt: new Date().toISOString(),
			}),
		);
		out.missing = await errorOf(Machine.boot({ storage: { name: "missing" } }));

		await new Promise((resolve, reject) => {
			const request = indexedDB.open("kwdisk:nocket.orphan-v1", 1);
			request.onupgradeneeded = () => {
				request.result.createObjectStore("blocks");
				request.result.createObjectStore("meta");
			};
			request.onsuccess = () => {
				request.result.close();
				resolve();
			};
			request.onerror = () => reject(request.error);
		});
		out.orphan = await errorOf(Machine.boot({ storage: { name: "orphan" } }));

		// A storage whose IndexedDB writes fail must not silently fall back to an
		// in-memory disk: the engine logs a fallback and the runtime turns it into
		// E_STORAGE, stops the kernel and deletes the partial database. The page
		// realm patch only reaches the inline kernel; worker failures are covered
		// by the failed-boot cleanup test below.
		const originalPut = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = function (...args) {
			if (this.transaction?.db?.name === "kwdisk:nocket.fallback-v1") {
				throw new DOMException("simulated quota failure", "QuotaExceededError");
			}
			return originalPut.apply(this, args);
		};
		try {
			out.fallback = await errorOf(InlineMachine.boot({ storage: { name: "fallback" } }));
			const afterFailure = await databases();
			out.fallbackLeftovers = {
				meta: localStorage.getItem("nocket:storage:fallback"),
				db: afterFailure.includes("kwdisk:nocket.fallback-v1"),
			};
		} finally {
			IDBObjectStore.prototype.put = originalPut;
		}
		const inlineFallbackVm = await InlineMachine.boot({ storage: { name: "fallback" } });
		try {
			await inlineFallbackVm.exec("sh", [
				"-c",
				"echo inline-recovered > /data/inline-recovered.txt",
			]);
			out.inlineFallbackRecovered = (
				await inlineFallbackVm.exec("cat /data/inline-recovered.txt")
			).stdout;
		} finally {
			await inlineFallbackVm.stop();
		}
		const fallbackVm = await Machine.boot({ storage: { name: "fallback" } });
		try {
			await fallbackVm.exec("sh", ["-c", "echo recovered > /data/recovered.txt"]);
			out.fallbackRecovered = (await fallbackVm.exec("cat /data/recovered.txt")).stdout;
		} finally {
			await fallbackVm.stop();
		}

		// A worker-realm engine fallback ("not attached persistently") must also be
		// detected from the worker's forwarded log and surface as E_STORAGE. A DB
		// whose meta looks valid to the page probe but lacks the blocks store makes
		// the worker engine fall back to an in-memory disk.
		await new Promise((resolve, reject) => {
			const request = indexedDB.open("kwdisk:nocket.worker-fallback-v1", 1);
			request.onupgradeneeded = () => {
				request.result.createObjectStore("meta");
			};
			request.onsuccess = () => {
				const db = request.result;
				const tx = db.transaction("meta", "readwrite");
				tx.objectStore("meta").put("nocket.worker-fallback-v1 size=4294967296 bs=4096", "identity");
				tx.objectStore("meta").put(true, "initialized");
				tx.oncomplete = () => {
					db.close();
					resolve();
				};
				tx.onerror = () => reject(tx.error);
			};
			request.onerror = () => reject(request.error);
		});
		localStorage.setItem(
			"nocket:storage:worker-fallback",
			JSON.stringify({
				version: 1,
				name: "worker-fallback",
				base: "base",
				template: "@nocket/base",
				createdAt: new Date().toISOString(),
			}),
		);
		out.workerFallback = await errorOf(Machine.boot({ storage: { name: "worker-fallback" } }));
		out.workerFallbackRemoved = await (await import("/index.mjs")).removeStorage("worker-fallback");
		out.workerFallbackDbAfterRemove = (await databases()).includes(
			"kwdisk:nocket.worker-fallback-v1",
		);
		return out;
	});

	assert.equal(storage.info.storage, "web-store");
	assert.equal(storage.info.template, "@nocket/base");
	assert.equal(storage.info.supports.storage, true);
	assert.equal(storage.write.exitCode, 0);
	assert.equal(storage.read.stdout, "persist-1\n");
	assert.equal(storage.sameTabLock.machine, true);
	assert.equal(storage.sameTabLock.code, "E_STORAGE");
	assert.match(storage.sameTabLock.message, /in use by another tab or machine/);
	const storedMetadata = JSON.parse(storage.metaWhileRunning ?? "null");
	assert.equal(storedMetadata.version, 1);
	assert.equal(storedMetadata.name, "web-store");
	assert.equal(storedMetadata.base, "base");
	assert.equal(storedMetadata.template, "@nocket/base");
	assert.ok(storage.databasesWhileRunning.includes("kwdisk:nocket.web-store-v1"));
	assert.equal(storage.mismatch.machine, true);
	assert.equal(storage.mismatch.code, "E_STORAGE");
	assert.match(storage.mismatch.message, /belongs to @nocket\/base, not custom/);
	assert.equal(storage.resumedTemplate, "@nocket/base");
	assert.equal(storage.resumedRead.stdout, "persist-1\n");
	assert.equal(storage.snapState, "stopped");
	assert.equal(storage.snapRead.exitCode, 0);
	assert.equal(storage.snapRead.stdout, "snap\n");
	assert.deepEqual(storage.persist, { storage: "base", template: "@nocket/base" });
	assert.equal(storage.persistResume.storage, "base");
	assert.equal(storage.persistResume.template, "@nocket/base");
	assert.equal(storage.persistResume.file.stdout, "base-persist\n");
	assert.equal(storage.corrupt.code, "E_STORAGE");
	assert.match(storage.corrupt.message, /corrupt/);
	assert.equal(storage.invalid.code, "E_STORAGE");
	assert.match(storage.invalid.message, /invalid/);
	assert.equal(storage.missing.code, "E_STORAGE");
	assert.match(storage.missing.message, /missing its disk/);
	assert.equal(storage.orphan.code, "E_STORAGE");
	assert.match(storage.orphan.message, /has a disk but no metadata/);
	assert.equal(storage.fallback.machine, true);
	assert.equal(storage.fallback.code, "E_STORAGE");
	assert.match(storage.fallback.message, /cannot open storage "fallback"/);
	assert.match(storage.fallback.message, /QuotaExceededError/);
	assert.deepEqual(storage.fallbackLeftovers, { meta: null, db: false });
	assert.equal(storage.inlineFallbackRecovered, "inline-recovered\n");
	assert.equal(storage.fallbackRecovered, "recovered\n");
	assert.equal(storage.workerFallback.machine, true);
	assert.equal(storage.workerFallback.code, "E_STORAGE");
	assert.match(storage.workerFallback.message, /cannot open storage "worker-fallback"/);
	assert.match(storage.workerFallback.message, /NotFoundError|not attached|blocks/i);
	assert.equal(storage.workerFallbackRemoved.name, "worker-fallback");
	assert.equal(storage.workerFallbackDbAfterRemove, false);

	// -----------------------------------------------------------------------
	// Storage management: list, export, remove, import, archive validation
	// -----------------------------------------------------------------------
	const management = await page.evaluate(async () => {
		const out = {};
		const { Machine, isMachineError, listStorages, removeStorage, exportStorage, importStorage } =
			await import("/index.mjs");
		out.functions = [listStorages, removeStorage, exportStorage, importStorage].every(
			(fn) => typeof fn === "function",
		);
		const errorOf = async (promise) => {
			try {
				await promise;
				return null;
			} catch (error) {
				return {
					machine: isMachineError(error),
					code: error?.code ?? null,
					message: String(error?.message ?? error),
					hint: error?.hint ?? null,
				};
			}
		};
		const databases = async () =>
			typeof indexedDB.databases === "function"
				? (await indexedDB.databases()).map((entry) => entry.name ?? "")
				: [];

		const initial = await listStorages();
		const statuses = Object.fromEntries(initial.map((entry) => [entry.name, entry.status]));
		out.initialStatuses = {
			webStore: statuses["web-store"],
			fallback: statuses.fallback,
			corrupt: statuses.corrupt,
			invalid: statuses.invalid,
			missing: statuses.missing,
			orphan: statuses.orphan,
		};
		out.initialEntries = {
			webStore: initial.find((entry) => entry.name === "web-store"),
			orphan: initial.find((entry) => entry.name === "orphan"),
		};

		const vm = await Machine.boot({ storage: { name: "mgmt-store" } });
		await vm.exec("sh", ["-c", "echo management > /data/mgmt.txt"]);
		const inUseList = await listStorages();
		out.inUseEntry = inUseList.find((entry) => entry.name === "mgmt-store");
		out.removeInUse = await errorOf(removeStorage("mgmt-store"));
		out.exportInUse = await errorOf(exportStorage("mgmt-store"));
		await vm.stop();

		out.readyEntry = (await listStorages()).find((entry) => entry.name === "mgmt-store");
		const blob = await exportStorage("mgmt-store");
		out.blob = {
			isBlob: blob instanceof Blob,
			size: blob.size,
			type: blob.type,
		};
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const prefix = new TextDecoder().decode(bytes.subarray(0, 2048));
		out.magic = prefix.startsWith("NOCKET-STORAGE-BACKUP 1\n");
		const first = prefix.indexOf("\n");
		const second = prefix.indexOf("\n", first + 1);
		const header = JSON.parse(prefix.slice(first + 1, second));
		out.header = header;

		out.removed = await removeStorage("mgmt-store");
		out.afterRemoveListed = (await listStorages()).some((entry) => entry.name === "mgmt-store");
		out.afterRemoveMeta = localStorage.getItem("nocket:storage:mgmt-store");
		out.afterRemoveDb = (await databases()).includes("kwdisk:nocket.mgmt-store-v1");
		out.removeAgain = await errorOf(removeStorage("mgmt-store"));

		out.imported = await importStorage(blob, { name: "mgmt-restored" });
		const restoredMeta = JSON.parse(localStorage.getItem("nocket:storage:mgmt-restored") ?? "null");
		out.restoredMeta = restoredMeta;
		out.restoredListed = (await listStorages()).find((entry) => entry.name === "mgmt-restored");
		const restoredVm = await Machine.boot({ storage: { name: "mgmt-restored" } });
		out.restoredTemplate = restoredVm.info.template;
		out.restoredRead = (await restoredVm.exec("cat /data/mgmt.txt")).stdout;
		await restoredVm.exec("sh", ["-c", "echo changed > /data/after.txt"]);
		await restoredVm.stop();

		out.conflict = await errorOf(
			importStorage(new Uint8Array(await blob.arrayBuffer()), { name: "mgmt-restored" }),
		);

		const corruptBytes = new Uint8Array(await blob.arrayBuffer());
		corruptBytes[corruptBytes.length - 1] ^= 0xff;
		out.forceCorrupt = await errorOf(
			importStorage(corruptBytes.buffer, { name: "mgmt-restored", force: true }),
		);
		const checkVm = await Machine.boot({ storage: { name: "mgmt-restored" } });
		out.afterFailedForce = {
			changed: (await checkVm.exec("cat /data/after.txt")).stdout,
			mgmt: (await checkVm.exec("cat /data/mgmt.txt")).stdout,
		};
		await checkVm.stop();

		out.forced = await importStorage(new Uint8Array(await blob.arrayBuffer()).buffer, {
			name: "mgmt-restored",
			force: true,
		});
		const forcedVm = await Machine.boot({ storage: { name: "mgmt-restored" } });
		out.afterForceHasAfterFile = (await forcedVm.exec("test -f /data/after.txt")).exitCode === 0;
		out.afterForceRead = (await forcedVm.exec("cat /data/mgmt.txt")).stdout;
		await forcedVm.stop();

		out.defaultImport = await importStorage(blob);
		out.defaultListed = (await listStorages()).find((entry) => entry.name === "mgmt-store");

		out.badMagic = await errorOf(
			importStorage(new Blob([new TextEncoder().encode("not an archive")]), {
				name: "bad-target",
			}),
		);
		out.badHeader = await errorOf(
			importStorage(
				new Blob([
					new TextEncoder().encode('NOCKET-STORAGE-BACKUP 1\n{"format":"nocket-storage"}\nbody'),
				]),
				{ name: "bad-header" },
			),
		);
		out.badType = await errorOf(importStorage(123, { name: "bad-type" }));
		out.badLeftovers = {
			meta: [
				localStorage.getItem("nocket:storage:bad-target"),
				localStorage.getItem("nocket:storage:bad-header"),
				localStorage.getItem("nocket:storage:bad-type"),
			],
			dbs: (await databases()).filter((name) => /bad-(target|header|type)/.test(name)),
		};

		localStorage.setItem("nocket:storage:corrupt", "{bad json");
		out.corruptStatus = (await listStorages()).find((entry) => entry.name === "corrupt")?.status;
		out.corruptExport = await errorOf(exportStorage("corrupt"));
		out.corruptRemove = await removeStorage("corrupt");
		out.invalidRemove = await removeStorage("invalid");
		out.missingExport = await errorOf(exportStorage("missing"));
		out.missingRemove = await removeStorage("missing");
		out.orphanExport = await errorOf(exportStorage("orphan"));
		out.orphanRemove = await removeStorage("orphan");
		out.orphanStatus = initial.find((entry) => entry.name === "orphan")?.status;

		// Clean up the storages this section created.
		await removeStorage("mgmt-restored");
		await removeStorage("mgmt-store");
		out.finalNames = (await listStorages()).map((entry) => entry.name);
		return out;
	});

	assert.equal(management.functions, true);
	assert.deepEqual(management.initialStatuses, {
		webStore: "ready",
		fallback: "ready",
		corrupt: "corrupt",
		invalid: "corrupt",
		missing: "missing-disk",
		orphan: "orphan",
	});
	assert.equal(management.initialEntries.webStore.template, "@nocket/base");
	assert.equal(management.initialEntries.webStore.base, "base");
	assert.match(management.initialEntries.orphan.detail, /no metadata/);
	assert.equal(management.inUseEntry.status, "in-use");
	assert.match(management.inUseEntry.detail, /in use by another tab or machine/);
	assert.equal(management.removeInUse.code, "E_STORAGE");
	assert.match(management.removeInUse.message, /in use by another tab or machine/);
	assert.equal(management.exportInUse.code, "E_STORAGE");
	assert.match(management.exportInUse.message, /in use by another tab or machine/);
	assert.equal(management.readyEntry.status, "ready");
	assert.deepEqual(management.blob.isBlob, true);
	assert.ok(management.blob.size > 1000);
	assert.equal(management.blob.type, "application/octet-stream");
	assert.equal(management.magic, true);
	assert.equal(management.header.format, "nocket-storage");
	assert.equal(management.header.version, 1);
	assert.equal(management.header.name, "mgmt-store");
	assert.equal(management.header.base, "base");
	assert.equal(management.header.template, "@nocket/base");
	assert.equal(management.header.engine, engineVersion);
	assert.equal(management.header.disk.format, "kwsparse+gzip");
	assert.equal(management.header.disk.size, 4 * 1024 * 1024 * 1024);
	assert.equal(management.header.disk.blockSize, 4096);
	assert.ok(management.header.disk.blocks > 0);
	assert.match(management.header.disk.sha256, /^[a-f0-9]{64}$/);
	assert.deepEqual(management.removed, {
		name: "mgmt-store",
		removed: ["kwdisk:nocket.mgmt-store-v1", "nocket:storage:mgmt-store"],
	});
	assert.equal(management.afterRemoveListed, false);
	assert.equal(management.afterRemoveMeta, null);
	assert.equal(management.afterRemoveDb, false);
	assert.equal(management.removeAgain.code, "E_STORAGE");
	assert.match(management.removeAgain.message, /does not exist/);
	assert.equal(management.imported.name, "mgmt-restored");
	assert.equal(management.imported.base, "base");
	assert.equal(management.imported.template, "@nocket/base");
	assert.equal(management.imported.replaced, false);
	assert.equal(management.imported.createdAt, management.header.createdAt);
	assert.equal(management.imported.archiveBytes, management.blob.size);
	assert.equal(management.imported.diskSize, 4 * 1024 * 1024 * 1024);
	assert.equal(management.imported.blocks, management.header.disk.blocks);
	assert.ok(management.imported.bodyBytes > 0);
	assert.equal(management.restoredMeta.version, 1);
	assert.equal(management.restoredMeta.name, "mgmt-restored");
	assert.equal(management.restoredMeta.template, "@nocket/base");
	assert.equal(management.restoredMeta.createdAt, management.header.createdAt);
	assert.equal(management.restoredListed.status, "ready");
	assert.equal(management.restoredTemplate, "@nocket/base");
	assert.equal(management.restoredRead, "management\n");
	assert.equal(management.conflict.code, "E_STORAGE");
	assert.match(management.conflict.message, /already exists/);
	assert.match(management.conflict.hint, /force/);
	assert.equal(management.forceCorrupt.code, "E_STORAGE");
	assert.match(management.forceCorrupt.message, /checksum|gzip|invalid/i);
	assert.deepEqual(management.afterFailedForce, { changed: "changed\n", mgmt: "management\n" });
	assert.equal(management.forced.replaced, true);
	assert.equal(management.afterForceHasAfterFile, false);
	assert.equal(management.afterForceRead, "management\n");
	assert.equal(management.defaultImport.name, "mgmt-store");
	assert.equal(management.defaultListed.status, "ready");
	assert.equal(management.badMagic.code, "E_STORAGE");
	assert.match(management.badMagic.message, /missing or wrong magic/);
	assert.equal(management.badHeader.code, "E_STORAGE");
	assert.equal(management.badType.code, "E_OPTION");
	assert.deepEqual(management.badLeftovers, { meta: [null, null, null], dbs: [] });
	assert.equal(management.orphanStatus, "orphan");
	assert.equal(management.corruptExport.code, "E_STORAGE");
	assert.match(management.corruptExport.message, /corrupt/);
	assert.equal(management.missingExport.code, "E_STORAGE");
	assert.match(management.missingExport.message, /missing its disk/);
	assert.equal(management.orphanExport.code, "E_STORAGE");
	assert.match(management.orphanExport.message, /no metadata/);
	assert.match(management.corruptRemove.removed.join(","), /nocket:storage:corrupt/);
	assert.match(management.invalidRemove.removed.join(","), /nocket:storage:invalid/);
	assert.match(management.missingRemove.removed.join(","), /nocket:storage:missing/);
	assert.match(management.orphanRemove.removed.join(","), /kwdisk:nocket\.orphan-v1/);
	assert.equal(management.finalNames.includes("mgmt-store"), false);
	assert.equal(management.finalNames.includes("mgmt-restored"), false);
	assert.equal(management.finalNames.includes("corrupt"), false);

	// -----------------------------------------------------------------------
	// Alpine in the browser: bundled image + persistent root overlay
	// -----------------------------------------------------------------------
	const alpine = await page.evaluate(async () => {
		const out = {};
		const { Machine } = await import("/index.mjs");
		const vm = await Machine.boot({
			template: "@nocket/alpine",
			storage: { name: "alpine-store" },
		});
		try {
			out.info = vm.info;
			out.os = await vm.exec("cat /etc/os-release");
			out.apk = await vm.exec("apk", ["--version"]);
			out.write = await vm.exec("sh", ["-c", "echo alpine-keep > /home/user/keep.txt"]);
			out.read = await vm.exec("cat", ["/home/user/keep.txt"]);
		} finally {
			await vm.stop();
		}
		return out;
	});

	assert.equal(alpine.info.template, "@nocket/alpine");
	assert.equal(alpine.info.storage, "alpine-store");
	assert.equal(alpine.info.supports.storage, true);
	assert.equal(alpine.os.exitCode, 0);
	assert.match(alpine.os.stdout, /ID=alpine/);
	assert.match(alpine.os.stdout, /Alpine Linux/);
	assert.equal(alpine.apk.exitCode, 0);
	assert.ok(alpine.apk.stdout.length > 0);
	assert.equal(alpine.write.exitCode, 0);
	assert.equal(alpine.read.stdout, "alpine-keep\n");

	// -----------------------------------------------------------------------
	// Reload: both storages survive a full page reload
	// -----------------------------------------------------------------------
	await page.reload();
	const reload = await page.evaluate(async () => {
		const out = {};
		const { Machine } = await import("/index.mjs");
		const base = await Machine.boot({ storage: { name: "web-store" } });
		try {
			out.template = base.info.template;
			out.note = await base.exec("cat /data/note.txt");
		} finally {
			await base.stop();
		}
		const alpineVm = await Machine.boot({ storage: { name: "alpine-store" } });
		try {
			out.alpineTemplate = alpineVm.info.template;
			out.alpineKeep = await alpineVm.exec("cat", ["/home/user/keep.txt"]);
		} finally {
			await alpineVm.stop();
		}
		return out;
	});
	assert.equal(reload.template, "@nocket/base");
	assert.equal(reload.note.stdout, "persist-1\npersist-2\n");
	assert.equal(reload.alpineTemplate, "@nocket/alpine");
	assert.equal(reload.alpineKeep.stdout, "alpine-keep\n");

	// -----------------------------------------------------------------------
	// Cross-tab lock: a second tab cannot open a held storage
	// -----------------------------------------------------------------------
	const held = await page.evaluate(async () => {
		const { Machine } = await import("/index.mjs");
		const vm = await Machine.boot({ storage: { name: "tab-store" } });
		window.__tabMachine = vm;
		await vm.exec("sh", ["-c", "echo tab > /data/tab.txt"]);
		return vm.info.storage;
	});
	assert.equal(held, "tab-store");
	const page2 = await context.newPage();
	watchPage(page2, "page2");
	await page2.goto(baseUrl);
	const locked = await page2.evaluate(async () => {
		const { Machine, isMachineError } = await import("/index.mjs");
		try {
			await Machine.boot({ storage: { name: "tab-store" } });
			return null;
		} catch (error) {
			return {
				machine: isMachineError(error),
				code: error?.code ?? null,
				message: String(error?.message ?? error),
			};
		}
	});
	assert.equal(locked.machine, true);
	assert.equal(locked.code, "E_STORAGE");
	assert.match(locked.message, /in use by another tab or machine/);
	await page.evaluate(async () => {
		await window.__tabMachine.stop();
		delete window.__tabMachine;
	});
	const released = await page2.evaluate(async () => {
		const { Machine } = await import("/index.mjs");
		const vm = await Machine.boot({ storage: { name: "tab-store" } });
		try {
			return { template: vm.info.template, file: (await vm.exec("cat /data/tab.txt")).stdout };
		} finally {
			await vm.stop();
		}
	});
	assert.equal(released.template, "@nocket/base");
	assert.equal(released.file, "tab\n");
	await page2.close();

	// -----------------------------------------------------------------------
	// A missing Alpine image maps to E_TEMPLATE with an actionable hint
	// -----------------------------------------------------------------------
	await page.route(
		"**/alpine.erofs",
		(route) => route.fulfill({ status: 200, contentType: "application/octet-stream", body: "" }),
		{ times: 1 },
	);
	const missingAlpine = await page.evaluate(async () => {
		const { Machine, isMachineError } = await import("/index.mjs");
		let failure = null;
		try {
			await Machine.boot({ template: "@nocket/alpine", storage: { name: "failed-store" } });
		} catch (error) {
			failure = {
				machine: isMachineError(error),
				code: error?.code ?? null,
				message: String(error?.message ?? error),
				hint: error?.hint ?? null,
			};
		}
		const dbs =
			typeof indexedDB.databases === "function"
				? (await indexedDB.databases()).map((entry) => entry.name ?? "")
				: [];
		const leftovers = {
			meta: localStorage.getItem("nocket:storage:failed-store"),
			db: dbs.includes("kwdisk:nocket.failed-store-v1"),
		};
		// A failed first boot leaves no metadata or IndexedDB database behind.
		const base = await Machine.boot({ storage: { name: "failed-store" } });
		try {
			await base.exec("sh", ["-c", "echo clean > /data/clean.txt"]);
			return {
				failure,
				leftovers,
				recovered: (await base.exec("cat /data/clean.txt")).stdout,
			};
		} finally {
			await base.stop();
		}
	});
	const failure = missingAlpine.failure;
	assert.ok(failure !== null);
	assert.equal(failure.machine, true);
	assert.equal(failure.code, "E_TEMPLATE");
	assert.match(failure.message, /distro image/);
	assert.match(failure.message, /does not support Range requests/);
	assert.match(failure.hint ?? "", /Range/);
	assert.deepEqual(missingAlpine.leftovers, { meta: null, db: false });
	assert.equal(missingAlpine.recovered, "clean\n");

	// -----------------------------------------------------------------------
	// CSP: blob workers allowed and blocked; auto falls back inline
	// -----------------------------------------------------------------------
	const cspErrors = [];
	const cspNone = await context.newPage();
	cspNone.on("pageerror", (error) => cspErrors.push(`csp-none pageerror: ${error.message}`));
	cspNone.on("console", (message) => {
		if (message.type() === "error") {
			const text = message.text();
			const expected =
				/Content Security Policy|Content-Security-Policy|worker-src|Refused to load blob:/i.test(
					text,
				);
			if (!expected) {
				cspErrors.push(`csp-none console.error: ${text}`);
			}
		}
	});
	await cspNone.goto(`${baseUrl}csp-none.html`);
	const cspNoneResult = await cspNone.evaluate(async () => {
		const out = {};
		const { Machine, createWebNocket, isMachineError } = await import("/index.mjs");
		const errorOf = async (promise) => {
			try {
				await promise;
				return null;
			} catch (error) {
				return {
					machine: isMachineError(error),
					code: error?.code ?? null,
					message: String(error?.message ?? error),
					hint: error?.hint ?? null,
				};
			}
		};
		const databases = async () =>
			typeof indexedDB.databases === "function"
				? (await indexedDB.databases()).map((entry) => entry.name ?? "")
				: [];
		const auto = await Machine.boot();
		out.auto = {
			transport: auto.info.transport,
			uname: (await auto.exec("uname -s")).stdout,
		};
		await auto.stop();

		const stored = await Machine.boot({ storage: { name: "csp-store" } });
		try {
			await stored.exec("sh", ["-c", "echo csp > /data/csp.txt"]);
		} finally {
			await stored.stop();
		}
		const resumed = await Machine.boot({ storage: { name: "csp-store" } });
		try {
			out.storage = {
				transport: resumed.info.transport,
				file: (await resumed.exec("cat /data/csp.txt")).stdout,
			};
		} finally {
			await resumed.stop();
		}

		out.worker = await errorOf(
			createWebNocket({ transport: "worker" }).Machine.boot({
				storage: { name: "csp-worker-fail" },
			}),
		);
		out.workerLeftovers = {
			meta: localStorage.getItem("nocket:storage:csp-worker-fail"),
			db: (await databases()).includes("kwdisk:nocket.csp-worker-fail-v1"),
		};

		const inline = await createWebNocket({ transport: "inline" }).Machine.boot();
		try {
			out.inline = {
				transport: inline.info.transport,
				uname: (await inline.exec("uname -s")).stdout,
			};
		} finally {
			await inline.stop();
		}
		return out;
	});
	assert.deepEqual(cspNoneResult.auto, { transport: "inline", uname: "Linux\n" });
	assert.deepEqual(cspNoneResult.storage, { transport: "inline", file: "csp\n" });
	assert.equal(cspNoneResult.worker?.machine, true);
	assert.equal(cspNoneResult.worker?.code, "E_UNSUPPORTED");
	assert.match(cspNoneResult.worker?.message ?? "", /Web Worker/);
	assert.match(cspNoneResult.worker?.hint ?? "", /worker-src blob:/);
	assert.match(cspNoneResult.worker?.hint ?? "", /transport: "inline"/);
	assert.deepEqual(cspNoneResult.workerLeftovers, { meta: null, db: false });
	assert.deepEqual(cspNoneResult.inline, { transport: "inline", uname: "Linux\n" });
	await cspNone.close();

	const cspBlob = await context.newPage();
	const cspBlobErrors = [];
	cspBlob.on("pageerror", (error) => cspBlobErrors.push(`csp-blob pageerror: ${error.message}`));
	cspBlob.on("console", (message) => {
		if (message.type() === "error") {
			cspBlobErrors.push(`csp-blob console.error: ${message.text()}`);
		}
	});
	await cspBlob.goto(`${baseUrl}csp-blob.html`);
	const cspBlobResult = await cspBlob.evaluate(async () => {
		const { Machine } = await import("/index.mjs");
		const vm = await Machine.boot();
		try {
			return {
				transport: vm.info.transport,
				uname: (await vm.exec("uname -s")).stdout,
			};
		} finally {
			await vm.stop();
		}
	});
	assert.deepEqual(cspBlobResult, { transport: "messages", uname: "Linux\n" });
	await cspBlob.close();
	assert.deepEqual(cspErrors, []);

	// -----------------------------------------------------------------------
	// Cross-origin isolation: shared transport and multiple CPUs
	// -----------------------------------------------------------------------
	const coi = await context.newPage();
	const coiErrors = [];
	coi.on("pageerror", (error) => coiErrors.push(`coi pageerror: ${error.message}`));
	coi.on("console", (message) => {
		if (message.type() === "error") {
			coiErrors.push(`coi console.error: ${message.text()}`);
		}
	});
	await coi.goto(`${baseUrl}coi.html`);
	const coiResult = await coi.evaluate(async () => {
		const out = { isolated: crossOriginIsolated };
		const { Machine } = await import("/index.mjs");
		const vm = await Machine.boot({ cpus: 2 });
		try {
			out.info = {
				transport: vm.info.transport,
				cpus: vm.info.cpus,
				memoryMiB: vm.info.memoryMiB,
			};
			out.nproc = (await vm.exec("nproc")).stdout.trim();
		} finally {
			await vm.stop();
		}
		return out;
	});
	assert.equal(coiResult.isolated, true);
	assert.deepEqual(coiResult.info, {
		transport: "shared",
		cpus: 2,
		memoryMiB: 512,
	});
	assert.equal(coiResult.nproc, "2");
	await coi.close();
	assert.deepEqual(cspBlobErrors, []);
	assert.deepEqual(coiErrors, []);

	// -----------------------------------------------------------------------
	// Transport comparison: boot time and page responsiveness under guest CPU load
	// -----------------------------------------------------------------------
	const perf = await page.evaluate(async () => {
		const { createWebNocket } = await import("/index.mjs");
		const Inline = createWebNocket({ transport: "inline" }).Machine;
		const WorkerMachine = createWebNocket({ transport: "worker" }).Machine;
		const bootMs = async (MachineClass, options) => {
			const started = performance.now();
			const vm = await MachineClass.boot(options);
			const elapsed = performance.now() - started;
			await vm.stop();
			return Math.round(elapsed);
		};
		const cpuLoad = async (MachineClass) => {
			const vm = await MachineClass.boot();
			try {
				let ticks = 0;
				let maxGapMs = 0;
				let last = performance.now();
				const timer = setInterval(() => {
					const now = performance.now();
					const gap = now - last;
					if (gap > maxGapMs) {
						maxGapMs = gap;
					}
					last = now;
					ticks++;
				}, 5);
				const started = performance.now();
				const result = await vm.exec("sh", ["-c", "timeout 1 yes > /dev/null 2>&1 || true"]);
				const execMs = Math.round(performance.now() - started);
				clearInterval(timer);
				return {
					execMs,
					maxGapMs: Math.round(maxGapMs),
					ticks,
					exitCode: result.exitCode,
					stdout: result.stdout,
					stderr: result.stderr,
				};
			} finally {
				await vm.stop();
			}
		};
		return {
			bootBaseInlineMs: await bootMs(Inline, { template: "@nocket/base" }),
			bootBaseWorkerMs: await bootMs(WorkerMachine, { template: "@nocket/base" }),
			bootAlpineInlineMs: await bootMs(Inline, { template: "@nocket/alpine" }),
			bootAlpineWorkerMs: await bootMs(WorkerMachine, { template: "@nocket/alpine" }),
			cpuInline: await cpuLoad(Inline),
			cpuWorker: await cpuLoad(WorkerMachine),
		};
	});
	assert.equal(perf.cpuInline.exitCode, 0);
	assert.equal(perf.cpuWorker.exitCode, 0);
	assert.ok(
		perf.cpuWorker.execMs >= 900,
		`guest CPU load ended too early: ${perf.cpuWorker.execMs} ms`,
	);
	assert.ok(
		perf.cpuWorker.maxGapMs <= 100,
		`worker page event loop stalled ${perf.cpuWorker.maxGapMs} ms during guest CPU load`,
	);
	assert.ok(
		perf.cpuWorker.ticks >= 20,
		`worker page received only ${perf.cpuWorker.ticks} timer ticks during guest CPU load`,
	);
	assert.ok(
		perf.cpuWorker.ticks > perf.cpuInline.ticks,
		`worker ticks (${perf.cpuWorker.ticks}) must exceed inline ticks (${perf.cpuInline.ticks})`,
	);
	assert.ok(
		perf.cpuWorker.maxGapMs <= perf.cpuInline.maxGapMs + 10,
		`worker max gap (${perf.cpuWorker.maxGapMs} ms) far exceeded inline (${perf.cpuInline.maxGapMs} ms)`,
	);

	assert.deepEqual(
		pageErrors,
		[],
		`browser reported errors (${target}): ${pageErrors.join(" | ")}`,
	);
	return {
		version: results.info.version,
		engine: results.info.engine,
		snapshotBytes: results.snapshot.bytes,
		storage: storage.resumedRead.stdout.trim(),
		alpine: alpine.info.template,
		perf,
	};
}

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/`;
const targets = resolveBrowserTargets();
let failed = false;
try {
	for (const target of targets) {
		let browser;
		try {
			browser = await launchBrowser(target);
			const summary = await runSuite(browser, target);
			console.log(`browser test passed (${target}):`, JSON.stringify(summary));
		} catch (error) {
			failed = true;
			console.error(`browser test failed (${target}):`, error);
		} finally {
			await browser?.close();
		}
	}
} finally {
	await new Promise((resolve) => server.close(resolve));
}
if (failed) {
	process.exitCode = 1;
}
