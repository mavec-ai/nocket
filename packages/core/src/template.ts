/**
 * Template references, storage names and deterministic cache keys.
 */

import { MachineError } from "./errors.ts";
import { type BuiltinTemplate, isBuiltinTemplate, type Recipe } from "./recipes.ts";

export interface TemplateUrlRef {
	/** HTTPS URL of an erofs/ext4 distro image (cold boot, no packages). */
	url: string;
	/** Optional SHA-256 of the image (64 hex characters). */
	sha256?: string;
}

export interface TemplatePathRef {
	/** Host path of a distro image (Node only). */
	path: string;
}

export type TemplateRef = BuiltinTemplate | TemplateUrlRef | TemplatePathRef;

export type StorageOption = "ephemeral" | "persist" | { name: string };

const STORAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;
const BUILTIN_LIST = "base, alpine, python-node, ffmpeg";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate `BootOptions.template`. Unknown built-in names are `E_TEMPLATE`; malformed refs are `E_OPTION`. */
export function validateTemplateRef(ref: unknown): TemplateRef {
	if (typeof ref === "string") {
		if (isBuiltinTemplate(ref)) {
			return ref;
		}
		throw new MachineError("E_TEMPLATE", `unknown template: ${JSON.stringify(ref)}`, {
			hint: `Use a built-in template (${BUILTIN_LIST}), or { url: "https://…" } / { path: "/…" } for a distro image.`,
		});
	}
	if (!isRecord(ref)) {
		throw new MachineError("E_OPTION", "template must be a built-in name, { url } or { path }", {
			hint: `Built-in templates: ${BUILTIN_LIST}.`,
		});
	}
	const keys = Object.keys(ref);
	const hasUrl = "url" in ref;
	const hasPath = "path" in ref;
	if (hasUrl === hasPath) {
		throw new MachineError(
			"E_OPTION",
			'template reference must have exactly one of "url" or "path"',
			{
				hint: 'Example: template: { url: "https://example.com/alpine.erofs" }.',
			},
		);
	}
	if (hasUrl) {
		const unknown = keys.filter((key) => key !== "url" && key !== "sha256");
		if (unknown.length > 0) {
			throw new MachineError(
				"E_OPTION",
				`unknown template reference field(s): ${unknown.join(", ")}`,
			);
		}
		const url = ref.url;
		if (typeof url !== "string" || url.length === 0) {
			throw new MachineError("E_OPTION", "template.url must be a non-empty string");
		}
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new MachineError("E_OPTION", `template.url is not a valid URL: ${JSON.stringify(url)}`);
		}
		if (parsed.protocol !== "https:") {
			throw new MachineError("E_OPTION", "template.url must use https", {
				hint: "Serve the image over HTTPS, or use { path } on Node.",
			});
		}
		const out: TemplateUrlRef = { url };
		if (ref.sha256 !== undefined) {
			if (typeof ref.sha256 !== "string" || !SHA256.test(ref.sha256)) {
				throw new MachineError("E_OPTION", "template.sha256 must be 64 hex characters");
			}
			out.sha256 = ref.sha256;
		}
		return out;
	}
	const unknown = keys.filter((key) => key !== "path");
	if (unknown.length > 0) {
		throw new MachineError(
			"E_OPTION",
			`unknown template reference field(s): ${unknown.join(", ")}`,
			{
				hint: "Path references only accept the path field; sha256 is supported with url references.",
			},
		);
	}
	const path = ref.path;
	if (typeof path !== "string" || path.length === 0) {
		throw new MachineError("E_OPTION", "template.path must be a non-empty string");
	}
	return { path };
}

export function templateLabel(ref: TemplateRef): string {
	return typeof ref === "string" ? ref : "custom";
}

/** Validate a storage name (letters, digits, `.`, `_`, `-`; max 64 chars). */
export function validateStorageName(name: string): string {
	if (typeof name !== "string" || !STORAGE_NAME.test(name)) {
		throw new MachineError("E_OPTION", `invalid storage name: ${JSON.stringify(name)}`, {
			hint: "Use 1–64 characters from letters, digits, dot, underscore or hyphen, starting with a letter or digit.",
		});
	}
	return name;
}

/** Storage name for a `storage` option, or `undefined` for ephemeral. */
export function storageNameFor(storage: StorageOption, label: string): string | undefined {
	if (storage === "ephemeral") {
		return undefined;
	}
	if (storage === "persist") {
		return validateStorageName(label);
	}
	if (isRecord(storage) && typeof storage.name === "string") {
		return validateStorageName(storage.name);
	}
	throw new MachineError("E_OPTION", 'storage must be "ephemeral", "persist" or { name }', {
		hint: 'Example: storage: "persist" or storage: { name: "work" }.',
	});
}

/** 64-bit FNV-1a of a string's UTF-8 bytes, as 16 lowercase hex digits. */
function fnv1a64(input: string): string {
	let hash = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (const byte of new TextEncoder().encode(input)) {
		hash ^= BigInt(byte);
		hash = (hash * prime) & mask;
	}
	return hash.toString(16).padStart(16, "0");
}

/** Deterministic cache key for an ephemeral snapshot recipe. */
export function recipeCacheKey(recipe: Recipe, engineVersion: string): string {
	const canonical = JSON.stringify({
		base: recipe.base,
		packages: recipe.packages,
		verify: recipe.verify,
		engine: engineVersion,
	});
	return `${recipe.name}-${fnv1a64(canonical)}`;
}
