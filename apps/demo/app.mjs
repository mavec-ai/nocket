import { isMachineError, Machine } from "./nocket/index.mjs";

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
};

/** @type {import("./nocket/index.mjs").Machine | null} */
let machine = null;
let busy = false;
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

function describeError(error) {
	return {
		code: isMachineError(error) ? error.code : "E_INTERNAL",
		message: error instanceof Error ? error.message : String(error),
		hint: isMachineError(error) && typeof error.hint === "string" ? error.hint : "",
	};
}

function renderFacts(info) {
	els.factVersion.textContent = info?.version ?? "—";
	els.factEngine.textContent = info?.engine ?? "—";
	els.factTemplate.textContent = info?.template ?? "—";
	els.factStorage.textContent = info === null ? "demo · IndexedDB" : `${info.storage} · IndexedDB`;
	els.factMemory.textContent = info === null ? "—" : `${info.memoryMiB} MiB`;
	els.templateTag.textContent = info?.template ?? "@nocket/alpine";
	if (info !== null) {
		els.footerEngine.textContent = info.engine;
	}
}

function syncControls() {
	const running = !busy && machine?.state === "running";
	els.bootButton.disabled = busy || machine?.state === "running";
	els.stopButton.disabled = busy || machine?.state !== "running";
	els.noteInput.disabled = !running;
	els.saveButton.disabled = !running;
	els.readButton.disabled = !running;
	els.reloadButton.disabled = busy;
	els.retryButton.disabled = busy;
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
		return;
	}

	machine = vm;
	storageKnown = true;
	renderFacts(vm.info);
	setMachineState("running", "Running");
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

void bootMachine();
