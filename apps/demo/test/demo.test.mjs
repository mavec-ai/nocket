// Browser test for the static Nocket demo in apps/demo/dist.
//
// Verifies the built site, Range requests, persistent Alpine boot, note
// save/read/reload, stop/resume without a template, cross-tab storage lock UI,
// and the Range-less error path in Chrome/Chromium, Firefox and WebKit.
// Usage: node apps/demo/test/demo.test.mjs (NOCKET_BROWSER=all for every engine)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import webPackage from "../../../packages/web/package.json" with { type: "json" };
import { ALPINE_IMAGE_SHA256 } from "../../../packages/web/src/runtime.ts";
import {
	launchBrowser,
	resolveBrowserTargets,
} from "../../../packages/web/test/browser-launch.mjs";
import { createStaticServer } from "../serve.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const demoDir = join(here, "..");
const demoDist = join(demoDir, "dist");
const webDist = join(here, "..", "..", "..", "packages", "web", "dist");

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// ---------------------------------------------------------------------------
// Static checks on the built demo (no browser needed)
// ---------------------------------------------------------------------------
const requiredDemoFiles = ["index.html", "styles.css", "app.mjs", "favicon.svg"];
for (const name of requiredDemoFiles) {
	const file = join(demoDist, name);
	assert.ok(existsSync(file), `apps/demo/dist/${name} is missing (run bun run build:demo)`);
	assert.ok(statSync(file).size > 0, `apps/demo/dist/${name} is empty`);
}
const html = readFileSync(join(demoDist, "index.html"), "utf8");
assert.match(html, /<script type="module" src="\.\/app\.mjs"><\/script>/);
assert.match(html, /href="\.\/styles\.css"/);
assert.match(html, /href="\.\/favicon\.svg"/);
assert.doesNotMatch(
	html,
	/<(?:script|link|img)[^>]+(?:src|href)="https?:\/\//i,
	"demo page must not load external assets",
);
const appSource = readFileSync(join(demoDist, "app.mjs"), "utf8");
assert.ok(appSource.includes('from "./nocket/index.mjs"'), "demo must import the local bundle");

const bundleFiles = readdirSync(webDist).filter((name) => name.endsWith(".mjs"));
assert.ok(bundleFiles.includes("index.mjs"));
for (const name of [...bundleFiles, "unkernel.wasm", "alpine.erofs"]) {
	const source = join(webDist, name);
	const target = join(demoDist, "nocket", name);
	assert.ok(existsSync(target), `apps/demo/dist/nocket/${name} is missing`);
	assert.equal(
		sha256(target),
		sha256(source),
		`apps/demo/dist/nocket/${name} differs from the bundle`,
	);
}
assert.equal(sha256(join(demoDist, "nocket", "alpine.erofs")), ALPINE_IMAGE_SHA256);

// ---------------------------------------------------------------------------
// Browser suites
// ---------------------------------------------------------------------------
const requests = [];
const server = createStaticServer({
	root: demoDist,
	onRequest: (entry) => requests.push(entry),
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/`;

function watchPage(page, label, errors) {
	page.on("pageerror", (error) => errors.push(`${label} pageerror: ${error.message}`));
	page.on("console", (message) => {
		if (message.type() === "error") {
			errors.push(`${label} console.error: ${message.text()}`);
		}
	});
}

async function waitForState(page, state, timeout = 120_000) {
	await page.waitForFunction(
		(wanted) => document.querySelector("#machine-state")?.dataset.state === wanted,
		state,
		{ timeout },
	);
}

async function waitForReady(page) {
	await page.waitForFunction(
		() => {
			const state = document.querySelector("#machine-state")?.dataset.state;
			const tone = document.querySelector("#note-status")?.dataset.tone;
			const saveDisabled = document.querySelector("#save-button")?.disabled;
			return state === "running" && tone !== "pending" && saveDisabled === false;
		},
		undefined,
		{ timeout: 120_000 },
	);
}

async function waitForStorageStatus(page, pattern, tone, timeout = 120_000) {
	await page.waitForFunction(
		({ source, flags, tone }) => {
			const element = document.querySelector("#storage-status");
			if (element === null) {
				return false;
			}
			if (tone !== undefined && element.dataset.tone !== tone) {
				return false;
			}
			return new RegExp(source, flags).test(element.textContent ?? "");
		},
		{ source: pattern.source, flags: pattern.flags, tone },
		{ timeout },
	);
}

async function removeStorageViaUi(page, name) {
	let message = "";
	page.once("dialog", (dialog) => {
		message = dialog.message();
		void dialog.accept();
	});
	await page.click(
		`#storage-list button[data-storage-action="remove"][data-storage-name="${name}"]`,
	);
	await waitForStorageStatus(page, new RegExp(`Removed storage "${name}"`), "ok");
	assert.match(message, new RegExp(`Remove storage "${name}"`));
	await page.waitForFunction(
		(wanted) =>
			document.querySelector(`#storage-list .storage-item[data-storage="${wanted}"]`) === null,
		name,
	);
}

async function runDemoSuite(browser, target) {
	const context = await browser.newContext({ acceptDownloads: true });
	const errors = [];
	try {
		const page = await context.newPage();
		watchPage(page, "page1", errors);
		requests.length = 0;
		await page.goto(baseUrl);
		await waitForReady(page);

		assert.equal(await page.locator("#machine-state").textContent(), "Running");
		assert.equal(await page.locator("#fact-template").textContent(), "@nocket/alpine");
		assert.equal(await page.locator("#fact-version").textContent(), webPackage.version);
		assert.equal(
			await page.locator("#fact-engine").textContent(),
			webPackage.dependencies.unkernel,
		);
		assert.equal(await page.locator("#fact-storage").textContent(), "demo · IndexedDB");
		assert.equal(await page.locator("#fact-transport").textContent(), "messages");
		assert.equal(await page.locator("#storage-panel").isVisible(), true);
		if (target === "webkit") {
			assert.match(await page.locator("#opfs-support").textContent(), /OPFS unavailable/);
		} else {
			assert.match(await page.locator("#opfs-support").textContent(), /OPFS available/);
		}
		const initialStorageText = await page.locator("#storage-list").textContent();
		assert.match(initialStorageText, /demo/);
		assert.match(initialStorageText, /IndexedDB/i);
		assert.match(initialStorageText, /in use/i);
		assert.equal(
			await page
				.locator('#storage-list .storage-item[data-storage="demo"]')
				.getAttribute("data-status"),
			"in-use",
		);
		assert.equal(
			await page.locator("#storage-status").textContent(),
			"Loaded 1 named storage on this origin.",
		);
		assert.equal(await page.locator("#fact-memory").textContent(), "512 MiB");
		assert.equal(await page.locator("#fact-state").textContent(), "running");
		assert.equal(await page.locator("#error-panel").isHidden(), true);
		assert.match(await page.locator("#note-status").textContent(), /No saved note yet/);
		assert.equal(await page.locator("#note-input").isEnabled(), true);
		assert.equal(await page.locator("#save-button").isEnabled(), true);
		assert.equal(await page.locator("#stop-button").isEnabled(), true);

		const alpineRequests = requests.filter(
			(entry) => entry.path === "/nocket/alpine.erofs" && entry.status === 206,
		);
		assert.ok(alpineRequests.length > 0, "Alpine boot must use HTTP Range requests");
		assert.match(alpineRequests[0].range ?? "", /^bytes=0-/);
		assert.ok(
			requests.some((entry) => entry.path === "/nocket/unkernel.wasm" && entry.status === 200),
			"engine wasm must be served",
		);

		// Storage actions fail cleanly while the running machine holds the Web Lock.
		await page.click(
			'#storage-list button[data-storage-action="export"][data-storage-name="demo"]',
		);
		await waitForStorageStatus(
			page,
			/Export failed: E_STORAGE: storage "demo" is in use by another tab or machine/,
			"error",
		);
		assert.match(
			await page.locator("#storage-status").textContent(),
			/Wait for the other nocket machine to stop/,
		);

		const stored = await page.evaluate(async () => ({
			meta: JSON.parse(localStorage.getItem("nocket:storage:demo") ?? "null"),
			dbs:
				typeof indexedDB.databases === "function"
					? (await indexedDB.databases()).map((entry) => entry.name ?? "")
					: null,
		}));
		assert.equal(stored.meta?.version, 2);
		assert.equal(stored.meta?.backend, "idb");
		assert.equal(stored.meta?.name, "demo");
		assert.equal(stored.meta?.base, "alpine");
		assert.equal(stored.meta?.template, "@nocket/alpine");
		assert.equal(stored.meta?.diskName, "nocket.demo");
		assert.match(stored.meta?.diskVersion ?? "", /^v1@[0-9a-f]{16}$/);
		assert.ok(Number.isFinite(Date.parse(stored.meta?.createdAt)));
		if (stored.dbs !== null) {
			assert.ok(
				stored.dbs.includes(`kwdisk:nocket.demo-${stored.meta.diskVersion}`),
				"storage database must exist after boot",
			);
		}

		const note = [
			`${target} persistent note`,
			`syntax check: ' " $HOME $(id) \`id\` | & ; < > *`,
			"last line",
		].join("\n");
		await page.fill("#note-input", note);
		await page.click("#save-button");
		await page.waitForFunction(
			() =>
				document.querySelector("#note-status")?.dataset.tone === "ok" &&
				(document.querySelector("#note-status")?.textContent ?? "").includes("Saved and synced"),
			undefined,
			{ timeout: 60_000 },
		);
		assert.match(await page.locator("#note-status").textContent(), /Saved and synced/);
		assert.match(await page.locator("#log").textContent(), /Saved \/home\/user\/note\.txt/);

		await page.fill("#note-input", "this text is replaced by Read file");
		await page.click("#read-button");
		await page.waitForFunction(
			(expected) =>
				document.querySelector("#note-input")?.value === expected &&
				(document.querySelector("#note-status")?.textContent ?? "").includes(
					"Read /home/user/note.txt",
				),
			note,
			{ timeout: 60_000 },
		);
		assert.equal(await page.inputValue("#note-input"), note);

		// Reload through the page button: it stops the machine (flushing disks and
		// releasing the Web Lock) and reloads; the note must be loaded from disk.
		requests.length = 0;
		await Promise.all([
			page.waitForEvent("load", { timeout: 60_000 }),
			page.click("#reload-button"),
		]);
		await page.waitForFunction(
			(expected) => {
				const state = document.querySelector("#machine-state")?.dataset.state;
				const tone = document.querySelector("#note-status")?.dataset.tone;
				const text = document.querySelector("#note-status")?.textContent ?? "";
				const saveDisabled = document.querySelector("#save-button")?.disabled;
				return (
					state === "running" &&
					tone === "ok" &&
					text.includes("Loaded the note saved in an earlier session") &&
					document.querySelector("#note-input")?.value === expected &&
					saveDisabled === false
				);
			},
			note,
			{ timeout: 120_000 },
		);
		assert.equal(await page.locator("#fact-template").textContent(), "@nocket/alpine");
		assert.equal(await page.inputValue("#note-input"), note);
		assert.match(await page.locator("#note-status").textContent(), /Loaded the note saved/);
		assert.match(await page.locator("#log").textContent(), /Loaded \/home\/user\/note\.txt/);
		assert.ok(
			requests.some((entry) => entry.path === "/nocket/alpine.erofs" && entry.status === 206),
			"reload must boot Alpine again from the same-origin image",
		);

		// A plain browser refresh (without the Stop button) must also keep the
		// synced note: save runs `sync`, so the blocks reached IndexedDB already.
		await page.reload({ waitUntil: "load" });
		await page.waitForFunction(
			(expected) => {
				const state = document.querySelector("#machine-state")?.dataset.state;
				const tone = document.querySelector("#note-status")?.dataset.tone;
				const text = document.querySelector("#note-status")?.textContent ?? "";
				const saveDisabled = document.querySelector("#save-button")?.disabled;
				return (
					state === "running" &&
					tone === "ok" &&
					text.includes("Loaded the note saved in an earlier session") &&
					document.querySelector("#note-input")?.value === expected &&
					saveDisabled === false
				);
			},
			note,
			{ timeout: 120_000 },
		);
		assert.equal(await page.locator("#fact-template").textContent(), "@nocket/alpine");
		assert.equal(await page.inputValue("#note-input"), note);

		// Stop releases the storage lock; Boot resumes the stored template without
		// passing a template.
		await page.click("#stop-button");
		await waitForState(page, "stopped");
		assert.equal(await page.locator("#fact-state").textContent(), "stopped");
		assert.equal(await page.locator("#note-input").isDisabled(), true);
		assert.equal(await page.locator("#save-button").isDisabled(), true);
		assert.equal(await page.locator("#boot-button").isEnabled(), true);
		assert.equal(await page.locator("#stop-button").isDisabled(), true);
		assert.match(await page.locator("#log").textContent(), /Web Lock were released/);
		assert.equal(
			await page
				.locator('#storage-list .storage-item[data-storage="demo"]')
				.getAttribute("data-status"),
			"ready",
		);

		await page.click("#boot-button");
		await waitForReady(page);
		assert.equal(await page.locator("#fact-template").textContent(), "@nocket/alpine");
		assert.match(
			await page.locator("#log").textContent(),
			/Booting the stored template with storage "demo"/,
		);
		await page.waitForFunction(
			(expected) => document.querySelector("#note-input")?.value === expected,
			note,
			{ timeout: 60_000 },
		);
		assert.match(await page.locator("#note-status").textContent(), /Loaded the note saved/);

		// A second tab cannot open the held storage: the demo shows E_STORAGE.
		const page2 = await context.newPage();
		watchPage(page2, "page2", errors);
		await page2.goto(baseUrl);
		await waitForState(page2, "error");
		assert.equal(await page2.locator("#machine-state").textContent(), "Error");
		assert.equal(await page2.locator("#error-panel").isVisible(), true);
		const lockTitle = await page2.locator("#error-title").textContent();
		assert.match(lockTitle, /^E_STORAGE: /);
		assert.match(lockTitle, /in use by another tab or machine/);
		assert.match(
			await page2.locator("#error-detail").textContent(),
			/Wait for the other nocket machine/,
		);
		assert.match(await page2.locator("#note-status").textContent(), /failed to boot/);
		assert.equal(await page2.locator("#note-input").isDisabled(), true);
		assert.equal(await page2.locator("#retry-button").isEnabled(), true);

		// Stopping the first tab releases the lock; retrying in the second tab boots
		// the stored Alpine machine and reads the same note.
		await page.click("#stop-button");
		await waitForState(page, "stopped");
		await page2.click("#retry-button");
		await waitForReady(page2);
		assert.equal(await page2.locator("#fact-template").textContent(), "@nocket/alpine");
		assert.equal(await page2.inputValue("#note-input"), note);
		assert.match(await page2.locator("#note-status").textContent(), /Loaded the note saved/);
		await page2.click("#stop-button");
		await waitForState(page2, "stopped");
		await page2.close();

		// Storage management UI: export, import, conflicts, OPFS errors and removal.
		await page.waitForFunction(
			() =>
				document.querySelector('#storage-list .storage-item[data-storage="demo"]')?.dataset
					.status === "ready",
		);
		const downloadPromise = page.waitForEvent("download", { timeout: 60_000 });
		await page.click(
			'#storage-list button[data-storage-action="export"][data-storage-name="demo"]',
		);
		const download = await downloadPromise;
		assert.equal(download.suggestedFilename(), "demo.nocket");
		const downloadPath = await download.path();
		assert.ok(downloadPath, "export must produce a download file");
		const archiveBytes = readFileSync(downloadPath);
		const archivePrefix = archiveBytes.subarray(0, 4096).toString("utf8");
		assert.ok(archivePrefix.startsWith("NOCKET-STORAGE-BACKUP 1\n"));
		const firstNewline = archivePrefix.indexOf("\n");
		const headerEnd = archivePrefix.indexOf("\n", firstNewline + 1);
		const archiveHeader = JSON.parse(archivePrefix.slice(firstNewline + 1, headerEnd));
		assert.equal(archiveHeader.format, "nocket-storage");
		assert.equal(archiveHeader.version, 1);
		assert.equal(archiveHeader.name, "demo");
		assert.equal(archiveHeader.base, "alpine");
		assert.equal(archiveHeader.template, "@nocket/alpine");
		assert.equal(archiveHeader.disk.format, "kwsparse+gzip");
		assert.equal(archiveHeader.disk.blockSize, 4096);
		assert.ok(archiveHeader.disk.blocks > 0);
		assert.match(archiveHeader.disk.sha256, /^[a-f0-9]{64}$/);
		await waitForStorageStatus(page, /Exported "demo" as demo\.nocket/, "ok");
		assert.match(
			await page.locator("#log").textContent(),
			/Exported storage "demo" as demo\.nocket/,
		);

		await page.setInputFiles("#import-file", {
			name: "demo.nocket",
			mimeType: "application/octet-stream",
			buffer: archiveBytes,
		});
		await page.fill("#import-name", "copy");
		await page.selectOption("#import-backend", "idb");
		await page.click("#import-button");
		await waitForStorageStatus(page, /Imported "copy" into IndexedDB/, "ok");
		const copyItem = page.locator('#storage-list .storage-item[data-storage="copy"]');
		assert.equal(await copyItem.count(), 1);
		assert.equal(await copyItem.getAttribute("data-status"), "ready");
		assert.match(await copyItem.textContent(), /@nocket\/alpine/);
		assert.match(await copyItem.textContent(), /IndexedDB/);
		assert.equal(await page.inputValue("#import-name"), "");
		assert.equal(await page.inputValue("#import-backend"), "idb");
		assert.equal(await page.inputValue("#import-file"), "");

		await page.setInputFiles("#import-file", {
			name: "demo.nocket",
			mimeType: "application/octet-stream",
			buffer: archiveBytes,
		});
		await page.fill("#import-name", "copy");
		await page.click("#import-button");
		await waitForStorageStatus(
			page,
			/Import failed: E_STORAGE: storage "copy" already exists/,
			"error",
		);
		assert.match(await page.locator("#storage-status").textContent(), /force/);
		assert.equal(await page.inputValue("#import-name"), "copy");

		await page.fill("#import-name", "copy-opfs");
		await page.selectOption("#import-backend", "opfs");
		await page.click("#import-button");
		if (target === "webkit") {
			await waitForStorageStatus(page, /Import failed: E_UNSUPPORTED/, "error");
			const importError = await page.locator("#storage-status").textContent();
			assert.match(importError, /OPFS/);
			assert.match(importError, /storageBackend/);
			assert.equal(
				await page.locator('#storage-list .storage-item[data-storage="copy-opfs"]').count(),
				0,
			);
			assert.equal(await page.inputValue("#import-name"), "copy-opfs");
		} else {
			await waitForStorageStatus(page, /Imported "copy-opfs" into OPFS/, "ok");
			const opfsCopyItem = page.locator('#storage-list .storage-item[data-storage="copy-opfs"]');
			assert.equal(await opfsCopyItem.count(), 1);
			assert.equal(await opfsCopyItem.getAttribute("data-status"), "ready");
			assert.match(await opfsCopyItem.textContent(), /OPFS/);
			assert.equal(await page.inputValue("#import-name"), "");
			assert.equal(await page.inputValue("#import-backend"), "idb");
		}

		if (target !== "webkit") {
			await removeStorageViaUi(page, "copy-opfs");
		}
		await removeStorageViaUi(page, "copy");
		assert.equal(await page.locator("#storage-list .storage-item").count(), 1);
		assert.match(await page.locator("#log").textContent(), /Removed storage "copy"/);

		await page.waitForFunction(
			() =>
				document.querySelector('#storage-list .storage-item[data-storage="demo"]')?.dataset
					.status === "ready",
		);
		await page.click(
			'#storage-list button[data-storage-action="migrate"][data-storage-name="demo"]',
		);
		if (target === "webkit") {
			await waitForStorageStatus(page, /Migration failed: E_UNSUPPORTED/, "error");
			const migrationError = await page.locator("#storage-status").textContent();
			assert.match(migrationError, /OPFS/);
			assert.match(migrationError, /storageBackend/);
			assert.match(
				await page.locator("#log").textContent(),
				/Migrating storage "demo" from IndexedDB to OPFS/,
			);
			const demoItem = page.locator('#storage-list .storage-item[data-storage="demo"]');
			assert.equal(await demoItem.getAttribute("data-status"), "ready");
			assert.match(await demoItem.textContent(), /IndexedDB/);
			assert.equal(
				await page
					.locator('#storage-list button[data-storage-action="migrate"][data-storage-name="demo"]')
					.count(),
				1,
			);
			assert.equal(await page.locator("#fact-storage").textContent(), "demo · IndexedDB");
			const meta = await page.evaluate(() =>
				JSON.parse(localStorage.getItem("nocket:storage:demo") ?? "null"),
			);
			assert.equal(meta.backend, "idb");
			assert.equal(meta.diskVersion, stored.meta.diskVersion);

			await page.click("#boot-button");
			await waitForReady(page);
			assert.equal(await page.locator("#fact-storage").textContent(), "demo · IndexedDB");
			assert.equal(await page.inputValue("#note-input"), note);
			await page.click("#stop-button");
			await waitForState(page, "stopped");
		} else {
			await waitForStorageStatus(page, /Migrated "demo" to OPFS/, "ok");
			assert.match(
				await page.locator("#storage-status").textContent(),
				/Disk identity and snapshot restore data were preserved/,
			);
			assert.match(await page.locator("#log").textContent(), /Migrated storage "demo" to OPFS:/);
			const demoItem = page.locator('#storage-list .storage-item[data-storage="demo"]');
			assert.equal(await demoItem.getAttribute("data-status"), "ready");
			assert.match(await demoItem.textContent(), /OPFS/);
			assert.match(await demoItem.textContent(), /@nocket\/alpine/);
			assert.equal(
				await page
					.locator('#storage-list button[data-storage-action="migrate"][data-storage-name="demo"]')
					.count(),
				0,
			);
			assert.equal(await page.locator("#fact-storage").textContent(), "demo · OPFS");
			const meta = await page.evaluate(() =>
				JSON.parse(localStorage.getItem("nocket:storage:demo") ?? "null"),
			);
			assert.equal(meta.backend, "opfs");
			assert.equal(meta.diskVersion, stored.meta.diskVersion);

			await page.click("#boot-button");
			await waitForReady(page);
			assert.equal(await page.locator("#fact-storage").textContent(), "demo · OPFS");
			assert.equal(await page.inputValue("#note-input"), note);
			assert.equal(
				await page
					.locator('#storage-list .storage-item[data-storage="demo"]')
					.getAttribute("data-status"),
				"in-use",
			);

			const opfsNote = `${target} note written after OPFS migration`;
			await page.fill("#note-input", opfsNote);
			await page.click("#save-button");
			await page.waitForFunction(
				() =>
					document.querySelector("#note-status")?.dataset.tone === "ok" &&
					(document.querySelector("#note-status")?.textContent ?? "").includes("Saved and synced"),
				undefined,
				{ timeout: 60_000 },
			);
			await page.reload({ waitUntil: "load" });
			await page.waitForFunction(
				(expected) => {
					const state = document.querySelector("#machine-state")?.dataset.state;
					const tone = document.querySelector("#note-status")?.dataset.tone;
					const text = document.querySelector("#note-status")?.textContent ?? "";
					return (
						state === "running" &&
						tone === "ok" &&
						text.includes("Loaded the note saved in an earlier session") &&
						document.querySelector("#note-input")?.value === expected &&
						document.querySelector("#save-button")?.disabled === false
					);
				},
				opfsNote,
				{ timeout: 120_000 },
			);
			assert.equal(await page.locator("#fact-storage").textContent(), "demo · OPFS");
			assert.equal(await page.inputValue("#note-input"), opfsNote);
			await page.click("#stop-button");
			await waitForState(page, "stopped");
			await page.waitForFunction(
				() =>
					document.querySelector('#storage-list .storage-item[data-storage="demo"]')?.dataset
						.status === "ready",
			);
		}

		assert.deepEqual(errors, [], `browser reported errors (${target}): ${errors.join(" | ")}`);
		await context.close();

		// Range-less server: Alpine boot fails with E_TEMPLATE, no storage is left
		// behind, and retrying after the server is fixed boots cleanly.
		const errorContext = await browser.newContext();
		const errorErrors = [];
		try {
			const errorPage = await errorContext.newPage();
			watchPage(errorPage, "errorPage", errorErrors);
			await errorPage.route(
				"**/nocket/alpine.erofs",
				(route) =>
					route.fulfill({ status: 200, contentType: "application/octet-stream", body: "" }),
				{ times: 1 },
			);
			await errorPage.goto(baseUrl);
			await waitForState(errorPage, "error");
			const title = await errorPage.locator("#error-title").textContent();
			assert.match(title, /^E_TEMPLATE: /);
			assert.match(title, /does not support Range requests/);
			assert.match(await errorPage.locator("#error-detail").textContent(), /Range/);
			assert.equal(await errorPage.locator("#retry-button").isEnabled(), true);
			const leftovers = await errorPage.evaluate(async () => ({
				meta: localStorage.getItem("nocket:storage:demo"),
				dbs:
					typeof indexedDB.databases === "function"
						? (await indexedDB.databases()).map((entry) => entry.name ?? "")
						: null,
			}));
			assert.equal(leftovers.meta, null, "failed first boot must not write metadata");
			if (leftovers.dbs !== null) {
				assert.ok(
					!leftovers.dbs.some((name) => name.startsWith("kwdisk:nocket.demo-")),
					"failed first boot must clean up its IndexedDB database",
				);
			}
			requests.length = 0;
			await errorPage.click("#retry-button");
			await waitForReady(errorPage);
			assert.equal(await errorPage.locator("#fact-template").textContent(), "@nocket/alpine");
			assert.match(await errorPage.locator("#note-status").textContent(), /No saved note yet/);
			assert.ok(
				requests.some((entry) => entry.path === "/nocket/alpine.erofs" && entry.status === 206),
				"retry must fetch Alpine with Range requests",
			);
			await errorPage.click("#stop-button");
			await waitForState(errorPage, "stopped");
			assert.deepEqual(
				errorErrors,
				[],
				`browser reported errors on error page (${target}): ${errorErrors.join(" | ")}`,
			);
		} finally {
			await errorContext.close();
		}

		return {
			version: webPackage.version,
			engine: webPackage.dependencies.unkernel,
			alpine: ALPINE_IMAGE_SHA256.slice(0, 12),
			noteChars: note.length,
		};
	} catch (error) {
		await context.close().catch(() => undefined);
		throw error;
	}
}

const targets = resolveBrowserTargets();
let failed = false;
try {
	for (const target of targets) {
		let browser;
		try {
			browser = await launchBrowser(target);
			const summary = await runDemoSuite(browser, target);
			console.log(`demo test passed (${target}):`, JSON.stringify(summary));
		} catch (error) {
			failed = true;
			console.error(`demo test failed (${target}):`, error);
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
