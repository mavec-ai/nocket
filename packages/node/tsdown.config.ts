import { defineConfig } from "tsdown";

export default defineConfig({
	entry: ["src/index.ts", "src/runtime.ts"],
	outDir: "dist",
	format: "esm",
	platform: "node",
	dts: true,
	clean: true,
	fixedExtension: true,
});
