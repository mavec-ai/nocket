/**
 * Built-in template recipes.
 *
 * A template is a recipe: a base distro plus apk packages and optional verify
 * commands. `python-node` and `ffmpeg` are built on `alpine`; `base` and
 * `alpine` are plain boots with no packages.
 */

export type BuiltinTemplate = "base" | "alpine" | "python-node" | "ffmpeg";

export interface RecipeStep {
	/** Command run with `sh -lc` in the guest after installation. */
	cmd: string;
	/** Text that must appear in the command's stdout. */
	expect: string;
}

export interface Recipe {
	name: BuiltinTemplate;
	base: "alpine" | "base";
	description: string;
	/** apk packages installed with `apk add --no-cache`. */
	packages: readonly string[];
	/** Checks run after installation; the first mismatch fails the build. */
	verify: readonly RecipeStep[];
}

export const BUILTIN_TEMPLATES: readonly Recipe[] = [
	{
		name: "base",
		base: "base",
		description: "Base shell: busybox and the unkernel guest tools, no distro image",
		packages: [],
		verify: [],
	},
	{
		name: "alpine",
		base: "alpine",
		description: "Alpine Linux 3.24 with apk (packages install with sudo apk add)",
		packages: [],
		verify: [],
	},
	{
		name: "python-node",
		base: "alpine",
		description: "Alpine with python3, nodejs and npm preinstalled",
		packages: ["python3", "nodejs", "npm"],
		verify: [
			{ cmd: "python3 -c 'print(6*7)'", expect: "42" },
			{ cmd: "node -e 'console.log(6*7)'", expect: "42" },
		],
	},
	{
		name: "ffmpeg",
		base: "alpine",
		description: "Alpine with ffmpeg preinstalled",
		packages: ["ffmpeg"],
		verify: [{ cmd: "ffmpeg -version", expect: "ffmpeg version" }],
	},
];

const BY_NAME: ReadonlyMap<string, Recipe> = new Map(
	BUILTIN_TEMPLATES.map((recipe) => [recipe.name, recipe]),
);

export function isBuiltinTemplate(value: unknown): value is BuiltinTemplate {
	return typeof value === "string" && BY_NAME.has(value);
}

export function getRecipe(name: BuiltinTemplate): Recipe {
	const recipe = BY_NAME.get(name);
	if (recipe === undefined) {
		throw new Error(`unknown built-in template: ${String(name)}`);
	}
	return recipe;
}
