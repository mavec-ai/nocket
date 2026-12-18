# @vmly/web

**vmly in the browser: a portable Linux machine in WebAssembly.**

```html
<script type="module">
	import { Machine } from "/path/to/@vmly/web/dist/index.mjs";
	const vm = await Machine.boot();
	console.log((await vm.exec("uname -s")).stdout); // Linux
	await vm.stop();
</script>
```

Requires WebAssembly JSPI: Chrome/Edge 137+, Firefox 153+, Safari 27+
(iOS/iPadOS 27+). Serve the `dist/` directory as static files:
`dist/index.mjs` (with its chunks) resolves `dist/unkernel.wasm` next to itself.

Supported: base shell, `template: { url }` distro images (HTTPS), `exec`,
`spawn`, `shell`, `fs`, `snapshot`/`restore`, `expose().fetch`, network policy
and custom `NetBackend`s (re-exports `wispBackend`, `fetchRoutes`, `MemoryFs`).
Persistent storage and recipe templates are Node features for now and are
rejected with typed errors (`E_UNSUPPORTED` / `E_TEMPLATE`).

Full documentation: https://github.com/mavec-ai/vmly

License: MIT. `dist/unkernel.wasm` is from `unkernel` (GPL-2.0; source offer in
the repository's `THIRD-PARTY.md`).
