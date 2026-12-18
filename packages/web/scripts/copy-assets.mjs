// Copies the engine wasm and the default Alpine distro image next to the
// browser bundle. The bundled code loads them with
// `new URL("./unkernel.wasm", import.meta.url)` and
// `new URL("./alpine.erofs", import.meta.url)`.
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const require = createRequire(import.meta.url);
const engineRoot = dirname(require.resolve("unkernel/package.json"));
const engineVersion = require("unkernel/package.json").version;

const wasmSource = join(engineRoot, "dist", "unkernel.wasm");
const wasmTarget = join(dist, "unkernel.wasm");
copyFileSync(wasmSource, wasmTarget);
const wasmSize = statSync(wasmTarget).size;
if (wasmSize < 1024 * 1024) {
	throw new Error(`copied unkernel.wasm looks too small: ${wasmSize} bytes`);
}
process.stdout.write(
	`copied unkernel.wasm (${(wasmSize / (1024 * 1024)).toFixed(1)} MB) to dist/\n`,
);

const alpineExpectedSha256 = "562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc";
const alpineSource = join(here, "..", "..", "..", "distros", `alpine-${engineVersion}.erofs`);
const alpineTarget = join(dist, "alpine.erofs");
copyFileSync(alpineSource, alpineTarget);
const alpineDigest = createHash("sha256").update(readFileSync(alpineTarget)).digest("hex");
if (alpineDigest !== alpineExpectedSha256) {
	throw new Error(
		`copied alpine.erofs SHA-256 mismatch: got ${alpineDigest}, expected ${alpineExpectedSha256}`,
	);
}
const alpineSize = statSync(alpineTarget).size;
process.stdout.write(
	`copied alpine.erofs (${(alpineSize / (1024 * 1024)).toFixed(2)} MB, sha256 ${alpineDigest.slice(0, 12)}…) to dist/\n`,
);
