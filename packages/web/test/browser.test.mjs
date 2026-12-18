// Browser integration test for @nocket/web: static bundle checks plus a real
// Chrome run of the built machine. Usage: node test/browser.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import webPackage from "../package.json" with { type: "json" };

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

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

const require = createRequire(import.meta.url);
const engineRoot = dirname(require.resolve("unkernel/package.json"));
const engineWasm = join(engineRoot, "dist", "unkernel.wasm");
const copiedWasm = join(dist, "unkernel.wasm");
assert.equal(
	sha256(copiedWasm),
	sha256(engineWasm),
	"dist/unkernel.wasm must match the pinned engine",
);
assert.ok(statSync(copiedWasm).size > 10 * 1024 * 1024);

// ---------------------------------------------------------------------------
// Static server for dist/ + a blank fixture page
// ---------------------------------------------------------------------------
const MIME = {
	".mjs": "text/javascript; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".wasm": "application/wasm",
	".html": "text/html; charset=utf-8",
};
const server = createServer((request, response) => {
	const url = new URL(request.url ?? "/", "http://localhost");
	if (url.pathname === "/") {
		response.writeHead(200, { "content-type": MIME[".html"] });
		response.end(
			'<!doctype html><html><head><meta charset="utf-8"><title>nocket test</title></head><body></body></html>',
		);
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
	response.writeHead(200, {
		"content-type": MIME[extname(file)] ?? "application/octet-stream",
		"cache-control": "no-store",
	});
	createReadStream(file).pipe(response);
});

async function launchBrowser() {
	const attempts = [];
	if (process.env.NOCKET_BROWSER_CHANNEL) {
		attempts.push({ channel: process.env.NOCKET_BROWSER_CHANNEL });
	}
	if (process.env.CHROME_PATH) {
		attempts.push({ executablePath: process.env.CHROME_PATH });
	}
	attempts.push({ channel: "chrome" });
	try {
		const bundled = chromium.executablePath();
		if (bundled && existsSync(bundled)) {
			attempts.push({ executablePath: bundled });
		}
	} catch {
		// playwright-core without an installed browser
	}
	let lastError;
	for (const options of attempts) {
		try {
			return await chromium.launch({ headless: true, args: ["--no-sandbox"], ...options });
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(
		`Could not launch Chrome or a Playwright Chromium. Install Chrome, or run "npx playwright install chromium". Last error: ${lastError}`,
	);
}

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/`;
const browser = await launchBrowser();
let failed = false;
try {
	const page = await browser.newPage();
	const pageErrors = [];
	page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
	page.on("console", (message) => {
		if (message.type() === "error") {
			pageErrors.push(`console.error: ${message.text()}`);
		}
	});
	await page.goto(baseUrl);
	const results = await page.evaluate(async () => {
		const out = {};
		const mod = await import("/index.mjs");
		out.exports = Object.keys(mod).sort();
		const { Machine, MachineError, isMachineError, MemoryFs, wispBackend, OFFICIAL_TEMPLATES } =
			mod;
		out.types = {
			machineErrorClass: typeof MachineError === "function",
			isMachineError: typeof isMachineError === "function",
			memoryFs: typeof MemoryFs === "function",
			wisp: typeof wispBackend === "function",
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
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 1300));
		out.guestCat = await vm.exec("cat /work/hello.txt");
		await vm.exec("echo from-guest > /work/g.txt");
		out.hostRead = await vm.fs.readText("/work/g.txt");
		out.fsOutside = await errorOf(vm.fs.read("/etc/os-release"));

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
		out.alpine = await errorOf(Machine.boot({ template: "@nocket/alpine" }));
		out.persist = await errorOf(Machine.boot({ storage: "persist" }));
		out.badOption = await errorOf(Machine.boot({ memoryMiB: 1 }));
		out.unknownTemplate = await errorOf(Machine.boot({ template: "nope" }));
		const aliasVm = await Machine.boot({ template: "@nocket/base" });
		out.aliasTemplate = aliasVm.info.template;
		await aliasVm.stop();
		return out;
	});

	assert.ok(results.exports.includes("Machine"));
	assert.ok(results.exports.includes("MachineError"));
	assert.deepEqual(results.types, {
		machineErrorClass: true,
		isMachineError: true,
		memoryFs: true,
		wisp: true,
		officialTemplates: ["@nocket/base", "@nocket/alpine"],
	});
	assert.deepEqual(results.info, {
		name: "nocket",
		version: webPackage.version,
		engine: "0.3.0-261211-8c60aa6",
		template: "@nocket/base",
		memoryMiB: 512,
		cpus: 1,
		storage: "ephemeral",
		network: "off",
		state: "running",
		transport: "inline",
		mounts: ["/work"],
		supports: { storage: false, hostEndpoints: false },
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
	assert.equal(results.alpine.code, "E_TEMPLATE");
	assert.match(results.alpine.hint ?? "", /\{ url/);
	assert.match(results.alpine.hint ?? "", /@nocket\/base/);
	assert.equal(results.persist.code, "E_UNSUPPORTED");
	assert.match(results.persist.hint ?? "", /ephemeral/);
	assert.equal(results.badOption.code, "E_OPTION");
	assert.equal(results.unknownTemplate.code, "E_TEMPLATE");
	assert.match(results.unknownTemplate.hint ?? "", /@nocket\/base, @nocket\/alpine/);
	assert.equal(results.aliasTemplate, "@nocket/base");

	assert.deepEqual(pageErrors, [], `browser reported errors: ${pageErrors.join(" | ")}`);
	console.log(
		"browser test passed:",
		JSON.stringify({
			version: results.info.version,
			engine: results.info.engine,
			snapshotBytes: results.snapshot.bytes,
		}),
	);
} catch (error) {
	failed = true;
	console.error(error);
} finally {
	await browser.close();
	await new Promise((resolve) => server.close(resolve));
}
if (failed) {
	process.exitCode = 1;
}
