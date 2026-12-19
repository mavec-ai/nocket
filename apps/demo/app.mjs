import {
	exportStorage,
	importStorage,
	isMachineError,
	listStorages,
	Machine,
	migrateStorage,
	removeStorage,
} from "./nocket/index.mjs";

const STORAGE_NAME = "demo";
const NOTE_PATH = "/home/user/note.txt";

function byId(id) {
	const element = document.getElementById(id);
	if (element === null) {
		throw new Error(`demo markup is missing #${id}`);
	}
	return element;
}

const els = {
	statusCard: byId("status-card"),
	machineState: byId("machine-state"),
	factVersion: byId("fact-version"),
	factEngine: byId("fact-engine"),
	factTemplate: byId("fact-template"),
	factTransport: byId("fact-transport"),
	factStorage: byId("fact-storage"),
	factMemory: byId("fact-memory"),
	factState: byId("fact-state"),
	templateTag: byId("template-tag"),
	bootButton: byId("boot-button"),
	stopButton: byId("stop-button"),
	noteForm: byId("note-form"),
	noteInput: byId("note-input"),
	saveButton: byId("save-button"),
	readButton: byId("read-button"),
	reloadButton: byId("reload-button"),
	noteStatus: byId("note-status"),
	log: byId("log"),
	clearLogButton: byId("clear-log-button"),
	errorPanel: byId("error-panel"),
	errorTitle: byId("error-title"),
	errorDetail: byId("error-detail"),
	retryButton: byId("retry-button"),
	footerEngine: byId("footer-engine"),
	opfsSupport: byId("opfs-support"),
	storageList: byId("storage-list"),
	importForm: byId("import-form"),
	importFile: byId("import-file"),
	importName: byId("import-name"),
	importBackend: byId("import-backend"),
	importForce: byId("import-force"),
	importButton: byId("import-button"),
	storageStatus: byId("storage-status"),
};

/** @type {import("./nocket/index.mjs").Machine | null} */
let machine = null;
let busy = false;
let storageBusy = false;
let storageRefreshId = 0;
let storageStatusFromAction = false;
/** @type {Array<import("./nocket/index.mjs").WebStorageInfo>} */
let storageEntries = [];
// After one successful boot the named storage exists, so later boots can omit
// the template and exercise the stored-template resume path.
let storageKnown = false;

function log(message) {
	const stamp = new Date().toISOString().slice(11, 19);
	els.log.textContent = `${els.log.textContent ?? ""}${stamp}  ${message}\n`;
	els.log.scrollTop = els.log.scrollHeight;
}

function setMachineState(state, label) {
	els.statusCard.dataset.state = state;
	els.machineState.dataset.state = state;
	els.machineState.textContent = label;
	els.factState.textContent = state;
}

function setNoteStatus(text, tone) {
	els.noteStatus.dataset.tone = tone;
	els.noteStatus.textContent = text;
}

function setStorageStatus(text, tone) {
	els.storageStatus.dataset.tone = tone;
	els.storageStatus.textContent = text;
}

function backendLabel(backend) {
	return backend === "opfs" ? "OPFS" : "IndexedDB";
}

function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function describeError(error) {
	return {
		code: isMachineError(error) ? error.code : "E_INTERNAL",
		message: error instanceof Error ? error.message : String(error),
		hint: isMachineError(error) && typeof error.hint === "string" ? error.hint : "",
	};
}

function showStorageError(verb, error) {
	const { code, message, hint } = describeError(error);
	const detail = `${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`;
	setStorageStatus(`${verb} failed: ${detail}`, "error");
	log(`Storage ${verb.toLowerCase()} failed: ${detail}`);
}

function renderStorageFact(info = machine?.info ?? null) {
	const name = info?.storage ?? STORAGE_NAME;
	const entry = storageEntries.find((candidate) => candidate.name === name);
	els.factStorage.textContent = `${name} · ${backendLabel(entry?.backend ?? "idb")}`;
}

function renderFacts(info) {
	els.factVersion.textContent = info?.version ?? "—";
	els.factEngine.textContent = info?.engine ?? "—";
	els.factTemplate.textContent = info?.template ?? "—";
	els.factTransport.textContent = info?.transport ?? "—";
	renderStorageFact(info);
	els.factMemory.textContent = info === null ? "—" : `${info.memoryMiB} MiB`;
	els.templateTag.textContent = info?.template ?? "@nocket/alpine";
	if (info !== null) {
		els.footerEngine.textContent = info.engine;
	}
}

function syncControls() {
	const locked = busy || storageBusy;
	const running = !locked && machine?.state === "running";
	els.bootButton.disabled = locked || machine?.state === "running";
	els.stopButton.disabled = locked || machine?.state !== "running";
	els.noteInput.disabled = !running;
	els.saveButton.disabled = !running;
	els.readButton.disabled = !running;
	els.reloadButton.disabled = locked;
	els.retryButton.disabled = locked;
	els.importFile.disabled = locked;
	els.importName.disabled = locked;
	els.importBackend.disabled = locked;
	els.importForce.disabled = locked;
	els.importButton.disabled = locked;
	for (const button of els.storageList.querySelectorAll("button[data-storage-action]")) {
		button.disabled = locked;
	}
}

const STORAGE_STATUS_LABELS = {
	ready: "ready",
	"in-use": "in use",
	corrupt: "corrupt",
	"missing-disk": "missing disk",
	orphan: "orphan",
};

function storageActionButton(action, name, label) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "button small";
	button.dataset.storageAction = action;
	button.dataset.storageName = name;
	button.textContent = label;
	button.setAttribute("aria-label", `${label} storage ${name}`);
	return button;
}

function renderStorageList() {
	const fragment = document.createDocumentFragment();
	if (storageEntries.length === 0) {
		const empty = document.createElement("li");
		empty.className = "storage-empty";
		empty.textContent = `No named storages on this origin yet. Boot the machine to create "${STORAGE_NAME}".`;
		fragment.append(empty);
	} else {
		for (const entry of storageEntries) {
			const item = document.createElement("li");
			item.className = "storage-item";
			item.dataset.storage = entry.name;
			item.dataset.status = entry.status;

			const main = document.createElement("div");
			main.className = "storage-main";
			const title = document.createElement("p");
			title.className = "storage-name";
			title.append(document.createTextNode(entry.name));
			const badges = document.createElement("span");
			badges.className = "storage-badges";
			if (entry.backend !== undefined) {
				const backend = document.createElement("span");
				backend.className = "badge";
				backend.dataset.backend = entry.backend;
				backend.textContent = backendLabel(entry.backend);
				badges.append(backend);
			}
			const status = document.createElement("span");
			status.className = "badge";
			status.dataset.status = entry.status;
			status.textContent = STORAGE_STATUS_LABELS[entry.status] ?? entry.status;
			badges.append(status);
			title.append(badges);
			main.append(title);

			const metaParts = [];
			if (entry.template !== undefined) {
				metaParts.push(entry.template);
			}
			if (entry.base !== undefined) {
				metaParts.push(`base ${entry.base}`);
			}
			if (entry.createdAt !== undefined) {
				metaParts.push(`created ${entry.createdAt}`);
			}
			if (entry.detail !== undefined) {
				metaParts.push(entry.detail);
			}
			if (metaParts.length > 0) {
				const meta = document.createElement("p");
				meta.className = "storage-meta";
				meta.textContent = metaParts.join(" · ");
				main.append(meta);
			}

			const actions = document.createElement("div");
			actions.className = "storage-actions";
			actions.append(storageActionButton("export", entry.name, "Export"));
			if (entry.backend === "idb") {
				actions.append(storageActionButton("migrate", entry.name, "Migrate to OPFS"));
			}
			actions.append(storageActionButton("remove", entry.name, "Remove"));

			item.append(main, actions);
			fragment.append(item);
		}
	}
	els.storageList.replaceChildren(fragment);
	syncControls();
}

async function refreshStorages() {
	const requestId = ++storageRefreshId;
	try {
		const entries = await listStorages();
		if (requestId !== storageRefreshId) {
			return;
		}
		storageEntries = entries;
		renderStorageList();
		renderStorageFact();
		if (!storageStatusFromAction) {
			const count = entries.length;
			setStorageStatus(
				`Loaded ${count} named storage${count === 1 ? "" : "s"} on this origin.`,
				"neutral",
			);
		}
	} catch (error) {
		if (requestId !== storageRefreshId) {
			return;
		}
		const { code, message, hint } = describeError(error);
		const detail = `${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`;
		setStorageStatus(`Cannot list storages: ${detail}`, "error");
		log(`Listing storages failed: ${detail}`);
	}
}

function probeBlobWorker(timeoutMs = 4000) {
	return new Promise((resolve) => {
		let settled = false;
		/** @type {string | undefined} */
		let url;
		/** @type {Worker | undefined} */
		let worker;
		/** @type {number | undefined} */
		let timer;
		const finish = (ok, reason) => {
			if (settled) {
				return;
			}
			settled = true;
			if (timer !== undefined) {
				window.clearTimeout(timer);
			}
			worker?.terminate();
			if (url !== undefined) {
				URL.revokeObjectURL(url);
			}
			resolve({ ok, reason });
		};
		try {
			url = URL.createObjectURL(
				new Blob(['postMessage("nocket-worker-ok");'], { type: "text/javascript" }),
			);
			worker = new Worker(url);
			timer = window.setTimeout(() => finish(false, "blob worker probe timed out"), timeoutMs);
			worker.addEventListener(
				"message",
				(event) => {
					if (event.data === "nocket-worker-ok") {
						finish(true, "");
					} else {
						finish(false, "blob worker returned an unexpected message");
					}
				},
				{ once: true },
			);
			worker.addEventListener(
				"error",
				(event) => {
					finish(false, event.message || "blob worker failed to load");
				},
				{ once: true },
			);
		} catch (error) {
			finish(false, error instanceof Error ? error.message : String(error));
		}
	});
}

async function probeOpfsSupport() {
	const report = (state, text, detail) => {
		els.opfsSupport.dataset.state = state;
		els.opfsSupport.textContent = text;
		els.opfsSupport.title = detail;
	};
	if (!window.isSecureContext) {
		report("unavailable", "OPFS unavailable", "OPFS needs a secure context (HTTPS or localhost).");
		return;
	}
	if (typeof navigator.storage?.getDirectory !== "function") {
		report(
			"unavailable",
			"OPFS unavailable",
			"This browser does not expose the origin private file system.",
		);
		return;
	}
	const worker = await probeBlobWorker();
	if (!worker.ok) {
		report(
			"unavailable",
			"OPFS unavailable",
			`OPFS storage needs a blob Web Worker: ${worker.reason}`,
		);
		return;
	}
	try {
		await navigator.storage.getDirectory();
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		report(
			"unavailable",
			"OPFS unavailable",
			`The browser refused OPFS in this context: ${detail}`,
		);
		return;
	}
	report("available", "OPFS available", "OPFS storage is available with the worker transport.");
}

function showBootError(error) {
	const { code, message, hint } = describeError(error);
	els.errorTitle.textContent = `${code}: ${message}`;
	els.errorDetail.textContent = hint.length > 0 ? hint : "Check the session log for details.";
	els.errorPanel.hidden = false;
	log(`Boot failed: ${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`);
}

function stripTrailingNewline(text) {
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}

async function loadExistingNote(vm) {
	const result = await vm.exec("cat", [NOTE_PATH]);
	if (result.exitCode === 0) {
		const saved = stripTrailingNewline(result.stdout);
		els.noteInput.value = saved;
		setNoteStatus("Loaded the note saved in an earlier session from /home/user/note.txt.", "ok");
		log(`Loaded /home/user/note.txt (${saved.length} chars).`);
		return;
	}
	els.noteInput.value = "";
	setNoteStatus("No saved note yet. Write one and choose Save to disk.", "neutral");
	log("No saved note at /home/user/note.txt yet.");
}

async function bootMachine() {
	if (busy) {
		return;
	}
	busy = true;
	els.errorPanel.hidden = true;
	setMachineState("booting", "Booting…");
	setNoteStatus("Booting @nocket/alpine…", "pending");
	syncControls();

	const options = storageKnown
		? { storage: { name: STORAGE_NAME } }
		: { template: "@nocket/alpine", storage: { name: STORAGE_NAME } };
	log(
		storageKnown
			? `Booting the stored template with storage "${STORAGE_NAME}"…`
			: `Booting @nocket/alpine with storage "${STORAGE_NAME}"…`,
	);

	let vm;
	try {
		vm = await Machine.boot(options);
	} catch (error) {
		machine = null;
		renderFacts(null);
		setMachineState("error", "Error");
		setNoteStatus("The machine failed to boot. See the error below.", "error");
		showBootError(error);
		busy = false;
		syncControls();
		void refreshStorages();
		return;
	}

	machine = vm;
	storageKnown = true;
	renderFacts(vm.info);
	setMachineState("running", "Running");
	await refreshStorages();
	log(
		`Running ${vm.info.template} · nocket ${vm.info.version} · engine ${vm.info.engine} · ${vm.info.memoryMiB} MiB.`,
	);
	try {
		await loadExistingNote(vm);
	} catch (error) {
		const { code, message, hint } = describeError(error);
		setNoteStatus(`${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`, "error");
		log(`Reading the note failed: ${code}: ${message}`);
	}
	busy = false;
	syncControls();
}

async function saveNote(event) {
	event.preventDefault();
	if (busy || machine?.state !== "running") {
		return;
	}
	busy = true;
	syncControls();
	const text = els.noteInput.value;
	try {
		// Pass the note as a positional argument so shell metacharacters stay literal.
		const write = await machine.exec("sh", [
			"-c",
			'printf "%s\\n" "$1" > "$2" && sync',
			"nocket-demo",
			text,
			NOTE_PATH,
		]);
		if (write.exitCode !== 0) {
			throw new Error(write.stderr.trim() || `write exited with code ${write.exitCode}`);
		}
		const read = await machine.exec("cat", [NOTE_PATH]);
		if (read.exitCode !== 0) {
			throw new Error(read.stderr.trim() || "could not read the note back");
		}
		const roundTrip = stripTrailingNewline(read.stdout);
		if (roundTrip !== text) {
			throw new Error("saved note does not match what was written");
		}
		setNoteStatus(
			"Saved and synced to /home/user/note.txt. Reload the page to prove it persisted.",
			"ok",
		);
		log(`Saved /home/user/note.txt (${text.length} chars) and synced the disk.`);
		els.errorPanel.hidden = true;
	} catch (error) {
		const { code, message, hint } = describeError(error);
		setNoteStatus(`${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`, "error");
		log(`Save failed: ${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`);
	} finally {
		busy = false;
		syncControls();
	}
}

async function readNote() {
	if (busy || machine?.state !== "running") {
		return;
	}
	busy = true;
	syncControls();
	try {
		const result = await machine.exec("cat", [NOTE_PATH]);
		if (result.exitCode !== 0) {
			setNoteStatus("No note file exists at /home/user/note.txt yet.", "neutral");
			log("Read /home/user/note.txt: file does not exist yet.");
			return;
		}
		const saved = stripTrailingNewline(result.stdout);
		els.noteInput.value = saved;
		setNoteStatus("Read /home/user/note.txt from disk.", "ok");
		log(`Read /home/user/note.txt (${saved.length} chars).`);
	} catch (error) {
		const { code, message, hint } = describeError(error);
		setNoteStatus(`${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`, "error");
		log(`Read failed: ${code}: ${message}`);
	} finally {
		busy = false;
		syncControls();
	}
}

async function stopMachine() {
	if (busy || machine?.state !== "running") {
		return;
	}
	busy = true;
	syncControls();
	try {
		await machine.stop();
		await refreshStorages();
		setMachineState("stopped", "Stopped");
		setNoteStatus(
			"Machine stopped. The note stays on disk; choose Boot machine to resume @nocket/alpine.",
			"neutral",
		);
		log("Machine stopped; the storage lease and Web Lock were released.");
	} catch (error) {
		const { code, message, hint } = describeError(error);
		setNoteStatus(`${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`, "error");
		log(`Stop failed: ${code}: ${message}`);
	} finally {
		busy = false;
		syncControls();
	}
}

function onStorageListClick(event) {
	const target = event.target;
	if (!(target instanceof Element)) {
		return;
	}
	const button = target.closest("button[data-storage-action]");
	if (!(button instanceof HTMLButtonElement)) {
		return;
	}
	const action = button.dataset.storageAction;
	const name = button.dataset.storageName;
	if (name === undefined) {
		return;
	}
	if (action === "export") {
		void exportStorageAction(name);
	} else if (action === "migrate") {
		void migrateStorageAction(name);
	} else if (action === "remove") {
		void removeStorageAction(name);
	}
}

async function exportStorageAction(name) {
	if (busy || storageBusy) {
		return;
	}
	storageStatusFromAction = true;
	storageBusy = true;
	syncControls();
	setStorageStatus(`Exporting storage "${name}"…`, "pending");
	try {
		const blob = await exportStorage(name);
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement("a");
		anchor.href = url;
		anchor.download = `${name}.nocket`;
		anchor.hidden = true;
		document.body.append(anchor);
		anchor.click();
		anchor.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
		setStorageStatus(`Exported "${name}" as ${name}.nocket (${formatBytes(blob.size)}).`, "ok");
		log(`Exported storage "${name}" as ${name}.nocket (${blob.size} bytes).`);
	} catch (error) {
		showStorageError("Export", error);
	} finally {
		storageBusy = false;
		syncControls();
	}
}

async function migrateStorageAction(name) {
	if (busy || storageBusy) {
		return;
	}
	storageStatusFromAction = true;
	storageBusy = true;
	syncControls();
	setStorageStatus(`Migrating storage "${name}" from IndexedDB to OPFS…`, "pending");
	log(`Migrating storage "${name}" from IndexedDB to OPFS…`);
	let lastPercent = -1;
	try {
		const result = await migrateStorage(name, {
			onProgress: ({ name: progressName, done, total }) => {
				const percent = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 100;
				if (percent !== lastPercent) {
					lastPercent = percent;
					setStorageStatus(
						`Migrating "${progressName}" from IndexedDB to OPFS… ${percent}% (${done}/${total} blocks)`,
						"pending",
					);
				}
			},
		});
		await refreshStorages();
		setStorageStatus(
			`Migrated "${name}" to OPFS (${result.blocks} blocks, ${formatBytes(result.bytes)}). Disk identity and snapshot restore data were preserved.`,
			"ok",
		);
		log(
			`Migrated storage "${name}" to OPFS: ${result.blocks} blocks, ${result.bytes} bytes, disk ${result.diskVersion}.`,
		);
	} catch (error) {
		await refreshStorages();
		showStorageError("Migration", error);
	} finally {
		storageBusy = false;
		syncControls();
	}
}

async function removeStorageAction(name) {
	if (busy || storageBusy) {
		return;
	}
	storageStatusFromAction = true;
	const confirmed = window.confirm(
		`Remove storage "${name}"? Its disk and metadata in this browser will be permanently deleted.`,
	);
	if (!confirmed) {
		setStorageStatus(`Removal of "${name}" was cancelled.`, "neutral");
		log(`Removal of storage "${name}" cancelled.`);
		return;
	}
	storageBusy = true;
	syncControls();
	setStorageStatus(`Removing storage "${name}"…`, "pending");
	try {
		const result = await removeStorage(name);
		if (name === STORAGE_NAME) {
			storageKnown = false;
		}
		await refreshStorages();
		setStorageStatus(
			`Removed storage "${name}" (${result.removed.length} item${result.removed.length === 1 ? "" : "s"}).`,
			"ok",
		);
		log(
			`Removed storage "${name}" (${result.removed.length} item${result.removed.length === 1 ? "" : "s"}).`,
		);
	} catch (error) {
		await refreshStorages();
		showStorageError("Remove", error);
	} finally {
		storageBusy = false;
		syncControls();
	}
}

async function importArchiveAction(event) {
	event.preventDefault();
	if (busy || storageBusy) {
		return;
	}
	storageStatusFromAction = true;
	const file = els.importFile.files?.[0];
	if (file === undefined) {
		setStorageStatus("Choose a .nocket archive file to import.", "error");
		return;
	}
	const requestedName = els.importName.value.trim();
	const backend = els.importBackend.value === "opfs" ? "opfs" : "idb";
	const options = { backend };
	if (requestedName.length > 0) {
		options.name = requestedName;
	}
	if (els.importForce.checked) {
		options.force = true;
	}
	storageBusy = true;
	syncControls();
	setStorageStatus(`Importing ${file.name} into ${backendLabel(backend)}…`, "pending");
	try {
		const result = await importStorage(file, options);
		els.importForm.reset();
		if (result.name === STORAGE_NAME) {
			storageKnown = true;
		}
		await refreshStorages();
		setStorageStatus(
			`Imported "${result.name}" into ${backendLabel(result.backend)} (${result.blocks} blocks, ${formatBytes(result.archiveBytes)} archive)${result.replaced ? ", replacing the existing storage" : ""}.`,
			"ok",
		);
		log(
			`Imported storage "${result.name}" into ${backendLabel(result.backend)}${result.replaced ? " (replaced existing storage)" : ""}.`,
		);
	} catch (error) {
		await refreshStorages();
		showStorageError("Import", error);
	} finally {
		storageBusy = false;
		syncControls();
	}
}

async function reloadPage() {
	if (busy) {
		return;
	}
	busy = true;
	syncControls();
	try {
		if (machine?.state === "running") {
			log("Stopping the machine to flush disks and release the lock before reloading…");
			await machine.stop();
		}
		window.location.reload();
	} catch (error) {
		const { code, message, hint } = describeError(error);
		setNoteStatus(`${code}: ${message}${hint.length > 0 ? ` — ${hint}` : ""}`, "error");
		log(`Reload failed: ${code}: ${message}`);
		busy = false;
		syncControls();
	}
}

els.noteForm.addEventListener("submit", (event) => {
	void saveNote(event);
});
els.readButton.addEventListener("click", () => {
	void readNote();
});
els.reloadButton.addEventListener("click", () => {
	void reloadPage();
});
els.stopButton.addEventListener("click", () => {
	void stopMachine();
});
els.bootButton.addEventListener("click", () => {
	void bootMachine();
});
els.retryButton.addEventListener("click", () => {
	void bootMachine();
});
els.clearLogButton.addEventListener("click", () => {
	els.log.textContent = "";
});
els.storageList.addEventListener("click", onStorageListClick);
els.importForm.addEventListener("submit", (event) => {
	void importArchiveAction(event);
});

void probeOpfsSupport();
void refreshStorages();
void bootMachine();
