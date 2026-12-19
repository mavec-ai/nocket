/**
 * Shared Playwright launcher for Nocket browser tests.
 *
 * NOCKET_BROWSER selects the engine: "chrome" (system Chrome, falling back to
 * a Playwright Chromium build), "chromium" (Playwright Chromium), "firefox",
 * "webkit", or "all" (Chrome/Chromium, Firefox, WebKit). Default: "chrome".
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright-core";

const KNOWN_BROWSERS = new Set(["chrome", "chromium", "firefox", "webkit"]);

export function resolveBrowserTargets(env = process.env) {
	const raw = (env.NOCKET_BROWSER ?? env.NOCKET_BROWSER_CHANNEL ?? "chrome").trim().toLowerCase();
	if (raw === "all") {
		return ["chrome", "firefox", "webkit"];
	}
	if (KNOWN_BROWSERS.has(raw)) {
		return [raw];
	}
	throw new Error(
		`unknown NOCKET_BROWSER value ${JSON.stringify(raw)}; use chrome, chromium, firefox, webkit or all`,
	);
}

function missingBrowserNote(target) {
	if (target === "chrome" || target === "chromium") {
		return 'Install Google Chrome, or run "node node_modules/playwright-core/cli.js install chromium".';
	}
	return `Run "node node_modules/playwright-core/cli.js install ${target}".`;
}

function browserTypeFor(target) {
	if (target === "firefox") {
		return firefox;
	}
	if (target === "webkit") {
		return webkit;
	}
	return undefined;
}

function chromeAttempts(target, env) {
	const attempts = [];
	if (target === "chrome") {
		if (env.CHROME_PATH) {
			attempts.push({
				label: "Chrome at CHROME_PATH",
				options: { executablePath: env.CHROME_PATH },
			});
		}
		attempts.push({ label: "Chrome (channel)", options: { channel: "chrome" } });
	}
	try {
		const bundled = chromium.executablePath();
		if (bundled && existsSync(bundled)) {
			attempts.push({ label: "Playwright Chromium", options: { executablePath: bundled } });
		}
	} catch {
		// playwright-core without an installed browser
	}
	return attempts;
}

export async function launchBrowser(target, env = process.env) {
	const type = browserTypeFor(target);
	if (type !== undefined) {
		try {
			return await type.launch({ headless: true });
		} catch (error) {
			throw new Error(
				`could not launch Playwright ${target}: ${error.message}. ${missingBrowserNote(target)}`,
			);
		}
	}
	if (target !== "chrome" && target !== "chromium") {
		throw new Error(`unknown browser target: ${JSON.stringify(target)}`);
	}
	const attempts = chromeAttempts(target, env);
	if (attempts.length === 0) {
		throw new Error(
			`could not launch ${target}: no Chrome or Playwright Chromium installed. ${missingBrowserNote(target)}`,
		);
	}
	const failures = [];
	for (const attempt of attempts) {
		try {
			return await chromium.launch({
				headless: true,
				args: ["--no-sandbox"],
				...attempt.options,
			});
		} catch (error) {
			failures.push(`${attempt.label}: ${error.message}`);
		}
	}
	throw new Error(
		`could not launch ${target}: ${failures.join(" | ")}. ${missingBrowserNote(target)}`,
	);
}

/**
 * Launch a persistent browser context (needed for WebKit OPFS: Playwright's
 * ephemeral WebKit contexts refuse `navigator.storage.getDirectory()`).
 * Returns the context plus a close() that removes the temporary profile.
 */
export async function launchPersistentContext(target, env = process.env) {
	const userDataDir = await mkdtemp(join(tmpdir(), `nocket-${target}-`));
	const cleanup = async () => {
		await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined);
	};
	const type = browserTypeFor(target);
	if (type !== undefined) {
		try {
			const context = await type.launchPersistentContext(userDataDir, { headless: true });
			return {
				context,
				userDataDir,
				async close() {
					try {
						await context.close();
					} finally {
						await cleanup();
					}
				},
			};
		} catch (error) {
			await cleanup();
			throw new Error(
				`could not launch persistent Playwright ${target}: ${error.message}. ${missingBrowserNote(target)}`,
			);
		}
	}
	if (target !== "chrome" && target !== "chromium") {
		await cleanup();
		throw new Error(`unknown browser target: ${JSON.stringify(target)}`);
	}
	const attempts = chromeAttempts(target, env);
	if (attempts.length === 0) {
		await cleanup();
		throw new Error(
			`could not launch ${target}: no Chrome or Playwright Chromium installed. ${missingBrowserNote(target)}`,
		);
	}
	const failures = [];
	for (const attempt of attempts) {
		try {
			const context = await chromium.launchPersistentContext(userDataDir, {
				headless: true,
				args: ["--no-sandbox"],
				...attempt.options,
			});
			return {
				context,
				userDataDir,
				async close() {
					try {
						await context.close();
					} finally {
						await cleanup();
					}
				},
			};
		} catch (error) {
			failures.push(`${attempt.label}: ${error.message}`);
		}
	}
	await cleanup();
	throw new Error(
		`could not launch ${target}: ${failures.join(" | ")}. ${missingBrowserNote(target)}`,
	);
}
