# @nocket/web

[![CI](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml/badge.svg)](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml)
[![npm @nocket/web](https://img.shields.io/npm/v/@nocket/web)](https://www.npmjs.com/package/@nocket/web)

**Nocket in the browser: a portable Linux machine in WebAssembly.**

```html
<script type="module">
	import { Machine } from "/path/to/@nocket/web/dist/index.mjs";
	const vm = await Machine.boot();
	console.log((await vm.exec("uname -s")).stdout); // Linux
	await vm.stop();
</script>
```

Requires WebAssembly JSPI: Chrome/Edge 137+, Firefox 153+, Safari 27+
(iOS/iPadOS 27+). Serve the `dist/` directory as static files:
`dist/index.mjs` (with its chunks) resolves `dist/unkernel.wasm` next to itself.

Supported: `@nocket/base` (alias `base`), `template: { url }` distro images (HTTPS),
`exec`, `spawn`, `shell`, `fs`, `snapshot`/`restore`, `expose().fetch`, network
policy and custom `NetBackend`s (re-exports `wispBackend`, `fetchRoutes`,
`MemoryFs`). Downloading `@nocket/alpine` (no hosted image), persistent storage and
host image `{ path }` references are Node features for now and are rejected with
typed errors (`E_TEMPLATE` / `E_UNSUPPORTED`) and hints.

For Node.js, use [`@nocket/node`](https://www.npmjs.com/package/@nocket/node) (SDK)
or [`@nocket/cli`](https://www.npmjs.com/package/@nocket/cli) (the `nocket` command).

Full documentation: https://github.com/mavec-ai/nocket

License: MIT. `dist/unkernel.wasm` is from `unkernel` (GPL-2.0; source offer in
the repository's `THIRD-PARTY.md`).
