import { defineConfig } from "tsdown";

export default defineConfig({
	entry: ["src/index.ts"],
	outDir: "dist",
	format: "esm",
	platform: "neutral",
	dts: true,
	clean: true,
	fixedExtension: true,
});
