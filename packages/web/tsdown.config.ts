import { defineConfig } from "tsdown";

export default defineConfig({
	entry: ["src/index.ts"],
	outDir: "dist",
	format: "esm",
	platform: "browser",
	dts: true,
	clean: true,
	fixedExtension: true,
	// The browser bundle is self-contained: core and the engine SDK are inlined
	// so one module import works without a bundler.
	deps: { alwaysBundle: [/.*/] },
});
