// Copies the engine wasm next to the browser bundle. The bundled code loads
// it with `new URL("./unkernel.wasm", import.meta.url)`.
import { copyFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const require = createRequire(import.meta.url);
const engineRoot = dirname(require.resolve("unkernel/package.json"));
const source = join(engineRoot, "dist", "unkernel.wasm");
const target = join(dist, "unkernel.wasm");
copyFileSync(source, target);
const size = statSync(target).size;
if (size < 1024 * 1024) {
	throw new Error(`copied unkernel.wasm looks too small: ${size} bytes`);
}
process.stdout.write(`copied unkernel.wasm (${(size / (1024 * 1024)).toFixed(1)} MB) to dist/\n`);
