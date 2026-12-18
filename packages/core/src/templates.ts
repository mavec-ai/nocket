/**
 * Official templates and template references.
 *
 * nocket ships two base templates:
 *
 *   @nocket/base    the base shell (busybox + guest tools), built into the engine
 *   @nocket/alpine  Alpine Linux 3.24 from the engine's distro image
 *
 * Short aliases `base` and `alpine` resolve to the canonical scoped names.
 * Packages on top of a base (python, node, ffmpeg, …) are installed inside the
 * machine — they are not templates. Alpine starts with its `main` repository
 * only; `/etc/kw-apk-enable` (run as the default user) adds the community repo
 * with npm, ffmpeg and friends, then `sudo apk add …` installs packages. A
 * template reference may also point directly at a distro image (`{ url }` or
 * `{ path }`).
 */

import { MachineError } from "./errors.ts";

export type OfficialTemplateName = "@nocket/base" | "@nocket/alpine";

export type TemplateAlias = "base" | "alpine";

/** The guest root a storage disk was created for. */
export type TemplateBase = "base" | "alpine" | "custom";

export interface OfficialTemplate {
	/** Canonical name, e.g. "@nocket/alpine". */
	readonly name: OfficialTemplateName;
	/** Short alias accepted anywhere the name is accepted. */
	readonly alias: TemplateAlias;
	readonly base: "base" | "alpine";
	readonly description: string;
}

export const OFFICIAL_TEMPLATES: readonly OfficialTemplate[] = [
	{
		name: "@nocket/base",
		alias: "base",
		base: "base",
		description: "Base shell: busybox and the unkernel guest tools, no distro image",
	},
	{
		name: "@nocket/alpine",
		alias: "alpine",
		base: "alpine",
		description: "Alpine Linux 3.24 with apk; /etc/kw-apk-enable adds the community repo",
	},
];

const OFFICIAL_BY_KEY: ReadonlyMap<string, OfficialTemplate> = new Map(
	OFFICIAL_TEMPLATES.flatMap((template) => [
		[template.name, template] as const,
		[template.alias, template] as const,
	]),
);

/** Resolve a canonical name or a short alias to its official template. */
export function officialTemplate(value: string): OfficialTemplate | undefined {
	return OFFICIAL_BY_KEY.get(value);
}

/** The official template for a storage base ("custom" has none). */
export function officialTemplateForBase(base: "base" | "alpine"): OfficialTemplate {
	const template = OFFICIAL_TEMPLATES.find((candidate) => candidate.base === base);
	if (template === undefined) {
		throw new Error(`no official template for base ${base}`);
	}
	return template;
}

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

/** A boot reference: an official template (canonical or alias), or a distro image. */
export type TemplateRef = OfficialTemplateName | TemplateAlias | TemplateUrlRef | TemplatePathRef;

export type StorageOption = "ephemeral" | "persist" | { name: string };

const STORAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate `BootOptions.template` and canonicalize official aliases.
 * Unknown names throw `E_TEMPLATE`; malformed references throw `E_OPTION`.
 */
export function validateTemplateRef(ref: unknown): TemplateRef {
	if (typeof ref === "string") {
		const template = officialTemplate(ref);
		if (template !== undefined) {
			return template.name;
		}
		if (ref === "python-node") {
			throw new MachineError("E_TEMPLATE", 'template "python-node" is not built in', {
				hint: "Boot @nocket/alpine and install the packages yourself: /etc/kw-apk-enable, then sudo apk add python3 nodejs npm",
			});
		}
		if (ref === "ffmpeg") {
			throw new MachineError("E_TEMPLATE", 'template "ffmpeg" is not built in', {
				hint: "Boot @nocket/alpine and install it yourself: /etc/kw-apk-enable, then sudo apk add ffmpeg",
			});
		}
		throw new MachineError("E_TEMPLATE", `unknown template: ${JSON.stringify(ref)}`, {
			hint: `Official templates: @nocket/base, @nocket/alpine (aliases: base, alpine). For a distro image pass { url: "https://…" } or { path: "/…" }.`,
		});
	}
	if (!isRecord(ref)) {
		throw new MachineError("E_OPTION", "template must be a template name, { url } or { path }", {
			hint: "Official templates: @nocket/base, @nocket/alpine.",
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

/** Display label: the canonical template name, or "custom" for a distro image reference. */
export function templateLabel(ref: TemplateRef): string {
	if (typeof ref === "string") {
		return officialTemplate(ref)?.name ?? ref;
	}
	return "custom";
}

/** Storage base of a template reference (aliases resolve to their official template). */
export function templateBase(ref: TemplateRef): TemplateBase {
	if (typeof ref === "string") {
		return officialTemplate(ref)?.base ?? "custom";
	}
	return "custom";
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
export function storageNameFor(storage: StorageOption, ref: TemplateRef): string | undefined {
	if (storage === "ephemeral") {
		return undefined;
	}
	if (storage === "persist") {
		return validateStorageName(templateBase(ref));
	}
	if (isRecord(storage) && typeof storage.name === "string") {
		const extra = Object.keys(storage).filter((key) => key !== "name");
		if (extra.length > 0) {
			throw new MachineError("E_OPTION", `unknown storage field(s): ${extra.join(", ")}`, {
				hint: "storage objects only accept a name.",
			});
		}
		return validateStorageName(storage.name);
	}
	throw new MachineError("E_OPTION", 'storage must be "ephemeral", "persist" or { name }', {
		hint: 'Example: storage: "persist" or storage: { name: "work" }.',
	});
}
