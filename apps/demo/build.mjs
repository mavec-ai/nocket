/**
 * Build the static Nocket demo into apps/demo/dist.
 *
 * Copies the demo's own static files plus the built browser bundle from
 * packages/web/dist into dist/nocket/ (index.mjs resolves unkernel.wasm and
 * alpine.erofs next to itself). Requires `@nocket/web` to be built first;
 * `bun run build:demo` runs its Turbo build before this script.
 */
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const demoDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(demoDir, "..", "..");
const webDist = join(repoRoot, "packages", "web", "dist");
const outDir = join(demoDir, "dist");
const nocketOut = join(outDir, "nocket");

const staticFiles = ["index.html", "styles.css", "app.mjs", "favicon.svg"];
const requiredWebFiles = ["index.mjs", "unkernel.wasm", "alpine.erofs"];

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fail(message) {
	console.error(`build:demo: ${message}`);
	process.exitCode = 1;
	throw new Error(message);
}

if (!existsSync(webDist)) {
	fail("packages/web/dist is missing; run `bun run build` first");
}
for (const name of requiredWebFiles) {
	const file = join(webDist, name);
	if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0) {
		fail(`packages/web/dist/${name} is missing or empty; run \`bun run build\` first`);
	}
}
for (const name of staticFiles) {
	if (!existsSync(join(demoDir, name))) {
		fail(`missing static source ${name}`);
	}
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(nocketOut, { recursive: true });

for (const name of staticFiles) {
	cpSync(join(demoDir, name), join(outDir, name));
}
cpSync(webDist, nocketOut, {
	recursive: true,
	// Ship runtime files only; declarations and source maps are not used by the browser.
	filter: (source) => !/\.(?:d\.mts|map)$/.test(source),
});

const unresolved = [];
for (const name of requiredWebFiles) {
	const source = join(webDist, name);
	const target = join(nocketOut, name);
	if (!existsSync(target) || sha256(source) !== sha256(target)) {
		unresolved.push(name);
	}
}
if (unresolved.length > 0) {
	fail(`copied bundle mismatch for ${unresolved.join(", ")}`);
}

const bundleFiles = readdirSync(nocketOut).sort();
const bundleBytes = bundleFiles.reduce((total, name) => {
	const stats = statSync(join(nocketOut, name));
	return total + (stats.isFile() ? stats.size : 0);
}, 0);
console.log(
	`built apps/demo/dist: ${staticFiles.length} site files + ${bundleFiles.length} bundle files ` +
		`(${(bundleBytes / (1024 * 1024)).toFixed(2)} MiB), alpine sha256 ${sha256(join(nocketOut, "alpine.erofs")).slice(0, 12)}…`,
);
