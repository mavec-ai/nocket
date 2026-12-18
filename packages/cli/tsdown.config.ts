import { defineConfig } from "tsdown";

export default defineConfig({
	entry: ["src/cli.ts"],
	outDir: "dist",
	format: "esm",
	platform: "node",
	dts: true,
	clean: true,
	fixedExtension: true,
});
