# @nocket/web

[![CI](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml/badge.svg)](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml)
[![npm @nocket/web](https://img.shields.io/npm/v/@nocket/web)](https://www.npmjs.com/package/@nocket/web)

**Nocket in the browser: a portable Linux machine in WebAssembly.**

```js
import { Machine } from "@nocket/web";

// @nocket/base: instant, offline, ephemeral, no network by default.
const base = await Machine.boot();
console.log((await base.exec("uname -s")).stdout); // Linux
await base.stop();

// @nocket/alpine with persistent storage (IndexedDB by default, optional OPFS).
const alpine = await Machine.boot({
	template: "@nocket/alpine",
	storage: { name: "work" },
});
console.log((await alpine.exec("cat /etc/os-release")).stdout); // Alpine Linux 3.24
await alpine.exec("sh", ["-c", "echo keep > /home/user/note.txt"]);
await alpine.stop(); // the overlay is kept in the named storage
```

Or load the built bundle directly from your origin:

```html
<script type="module">
	import { Machine } from "/static/nocket/index.mjs";
	const vm = await Machine.boot();
	console.log((await vm.exec("uname -a")).stdout);
	await vm.stop();
</script>
```

## Requirements

WebAssembly JSPI: Chrome/Edge 137+, Firefox 153+, Safari 27+ (iOS/iPadOS 27+).
The repository's browser suites run on every CI pass in Chrome plus Playwright
Firefox 162 and WebKit 27.2 (Safari 27.2 engine). There is a static,
Vercel-ready demo of persistent `@nocket/alpine` at
[apps/demo](https://github.com/mavec-ai/nocket/tree/main/apps/demo).
Serve the whole `dist/` directory as static files: `dist/index.mjs` (and its chunks)
resolves `dist/unkernel.wasm` and `dist/alpine.erofs` next to itself with
`new URL("./…", import.meta.url)`, so do not rename or split those files from the
bundle.

**`@nocket/alpine` loads `dist/alpine.erofs` from the same directory with HTTP Range
requests.** The static server must support Range requests (`206 Partial Content` and
`Content-Range`); check with:

```sh
curl -s -o /dev/null -D - -H "Range: bytes=0-15" https://your.site/static/nocket/alpine.erofs
# look for: HTTP/… 206  and  Content-Range: bytes 0-15/4046848
```

A server that ignores `Range` (returning `200`) cannot boot the bundled Alpine image;
host `alpine.erofs` on a Range-capable static host/CDN, or pass your own image with
`template: { url: "https://…/image.erofs" }` (cross-origin images additionally need
CORS with `Access-Control-Expose-Headers: Content-Range`). `@nocket/base` has no image
and works everywhere.

`Machine.boot()` runs the kernel in a dedicated Web Worker by default and falls back
to the inline page-thread kernel when blob workers cannot start. The engine creates
its worker from a blob URL, so a strict Content-Security-Policy needs `worker-src blob:`.
Sites that use a CSP should allow at least:

```text
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src blob:; connect-src 'self'
```

See [Worker transport, CSP and multi-CPU](#worker-transport-csp-and-multi-cpu).

## What works

- **Templates:** `@nocket/base` (alias `base`), `@nocket/alpine` (alias `alpine`,
  bundled image), and `template: { url, sha256? }` HTTPS distro images. Host image
  `{ path }` references are Node-only (`E_UNSUPPORTED`).
- **Persistent storage:** named storages backed by an engine data disk in
  **IndexedDB by default** or **OPFS (opt-in)**, with metadata in `localStorage`
  (`nocket:storage:<name>`, record version 2) and an exclusive Web Lock.
  `storage: "persist"` names the disk after the template base; `storage: { name }`
  resumes the stored template when `template` is omitted; base/template mismatch,
  in-use storage, missing/corrupt metadata or disk all fail with `E_STORAGE` before
  booting. Storage is scoped to the browser origin (not shared across browsers or
  devices), and one machine/tab holds a storage at a time; closing the tab or calling
  `stop()` releases the lock. Clearing site data deletes storages. The kernel runs in
  a dedicated Web Worker by default and attaches the disk from there; storage
  probing, locks, metadata, list/remove/export/import and migration stay on the page
  thread. Legacy version-1 metadata and `kwdisk:nocket.<name>-v1` IndexedDB disks
  keep working; new storages/imports use a unique disk generation
  (`nocket.<name>-v1@<16 hex>`) so replacement is staged atomically. See
  [Storage backends](#storage-backends-indexeddb-default-opfs-opt-in).
- **Machine API:** `exec` (including `maxOutputBytes` and timeout/abort),
  `spawn`, `shell`, `fs`, `syncMounts`, `snapshot`/`restore`/`reset`, `expose().fetch`
  (no host socket; `url` is undefined), network `policy` and custom `NetBackend`s
  (re-exports `wispBackend`, `fetchRoutes`, `MemoryFs`). `vm.info.transport` is
  `"messages"` for the default worker, `"shared"` for a cross-origin isolated worker,
  or `"inline"` when the kernel runs on the page thread.
- **Network is OFF by default** (`net: "auto"` means no network device on web). Pass a
  `NetBackend` such as `wispBackend("wss://…")` to give the guest network — Alpine's
  `apk add` needs one. Custom `NetBackend`/policy networks run on the inline
  transport (closures cannot cross into a worker); auto transport selects inline for
  them automatically, and explicit `transport: "worker"` rejects them with
  `E_UNSUPPORTED`.
- **Storage management and backup:** export/import/list/remove named storages
  with the helpers exported from `@nocket/web`:

  ```js
  import {
    listStorages,
    exportStorage,
    importStorage,
    migrateStorage,
    removeStorage,
  } from "@nocket/web";

  const entries = await listStorages(); // status + backend: idb | opfs
  const blob = await exportStorage("work"); // portable .nocket archive Blob
  // Save the Blob (e.g. URL.createObjectURL) and later:
  await importStorage(blob, { name: "restored", backend: "opfs" }); // { force: true } to replace
  await removeStorage("work"); // refused while a machine/lock holds it
  await migrateStorage("work", { onProgress: (p) => console.log(p.done, p.total) });
  ```

  Archives use the same `NOCKET-STORAGE-BACKUP 1` format as `nocket storage
  export/import` on Node (metadata + gzipped kwsparse non-zero blocks +
  SHA-256), so storages move between the browser, OPFS, IndexedDB and the CLI.
  Exports read either backend. Imports validate the whole archive before touching
  any existing storage, stage a new disk generation in the target backend, swap
  metadata only after the new disk is complete, and clean up replaced artifacts
  best-effort. A failed import (including a forced one) leaves the existing
  storage readable and removes staging leftovers; corrupt archives and quota
  failures surface as `E_STORAGE`. `removeStorage` returns labels like
  `kwdisk:<diskId>` for IndexedDB and `kwdisk/<diskId>` for OPFS and removes every
  artifact for that storage name.

## Storage backends (IndexedDB default, OPFS opt-in)

IndexedDB is the default because it works everywhere Nocket runs: inline or worker
transport, CSP-blocked blob workers, private-like browser contexts (including
Playwright WebKit ephemeral contexts) and machines with custom `NetBackend`/policy
closures. OPFS is an explicit opt-in for faster synchronous disk I/O inside the
worker kernel:

```js
import { createWebNocket, migrateStorage } from "@nocket/web";

// New storages use OPFS; existing storages keep their recorded backend.
const { Machine: OpfsMachine } = createWebNocket({
	transport: "worker",
	storageBackend: "opfs",
});
const vm = await OpfsMachine.boot({ storage: { name: "work-opfs" } });

// Explicit one-way migration of an existing IndexedDB storage (progress + quota checks):
const result = await migrateStorage("work", {
	onProgress: ({ name, done, total }) => console.log(name, done, total),
});

// Or migrate an existing IndexedDB storage on first boot behind an explicit runtime option:
const { Machine: MigratingMachine } = createWebNocket({
	transport: "worker",
	migrateToOpfs: true,
	onStorageMigrationProgress: (p) => console.log(p.name, p.done, p.total),
});
```

- **Requirements:** OPFS needs a secure context (`https` or `localhost`), browser
  OPFS support, the Web Worker transport, and no custom network backend/policy
  (custom backends run inline, which cannot host an OPFS disk). Where any of these
  is missing, OPFS opt-in/migration/import fails early with `E_UNSUPPORTED` and a
  hint to use `storageBackend: "idb"` (the default); it never silently falls back.
  `storageBackend` selects the backend for **new** storages and default imports;
  existing storages keep their recorded backend unless `migrateToOpfs: true` is set
  on the opening boot.
- **Migration is one way and snapshot-safe:** `migrateStorage(name)` and boot-time
  migration copy the IndexedDB blocks into an engine-compatible OPFS disk with the
  same disk id (`nocket.<name>-v1` / generation), uid and write generation, then
  atomically switch metadata and delete the old IndexedDB database. Snapshots taken
  before migration restore on the migrated OPFS disk. The copy checks
  `navigator.storage.estimate()` first and fails with `E_STORAGE` (hint: existing
  storage untouched) when quota is insufficient; write failures remove the partial
  OPFS target and leave metadata/IndexedDB intact. To go back from OPFS, export the
  storage and import a copy with `backend: "idb"` under a new name (or force-replace
  another storage).
- **OPFS cleanup/failure paths:** failed OPFS first boots delete the pending OPFS
  directory and leave no metadata; `listStorages()` reports `missing-disk`,
  `corrupt`, `orphan` and `in-use` for OPFS directories too (incomplete/invalid
  headers and unexpected extent files are corrupt); `removeStorage()` deletes OPFS
  directories recursively under the storage Web Lock.
- **Legacy compatibility:** metadata written by earlier `@nocket/web` versions
  (`version: 1`) is still read as IndexedDB `kwdisk:nocket.<name>-v1`; new metadata
  is `version: 2` with `backend`, `diskName` and `diskVersion` (old SDK versions
  reject version 2 instead of misreading an OPFS storage).
- **Measured in the browser suite:** short OPFS/IndexedDB storage microbenchmarks
  varied by engine and run (sometimes OPFS faster, sometimes comparable/slower).
  Together with the compatibility reasons above, that keeps IndexedDB as the
  default while OPFS stays available when an app explicitly wants it.

## Worker transport, CSP and multi-CPU

`Machine` uses `transport: "auto"`: it probes a blob module worker once and runs the
kernel there when available. If `Worker`/blob URLs are unavailable or blocked by CSP,
it quietly uses the inline page-thread kernel. Pending storage metadata/databases from
a failed attempt are discarded either way. To choose explicitly:

```js
import { createWebNocket } from "@nocket/web";

const WorkerMachine = createWebNocket({ transport: "worker" }).Machine;
const InlineMachine = createWebNocket({ transport: "inline" }).Machine;
```

- **CSP:** the worker script is a blob module. With `worker-src 'none'` (or without
  `worker-src blob:`), auto falls back to inline and `transport: "worker"` rejects
  with `E_UNSUPPORTED` and a hint. Allow `worker-src blob:` and `'wasm-unsafe-eval'`
  in `script-src` for WebAssembly; use `connect-src 'self'` for the same-origin
  Alpine image. `worker-src blob:` alone is enough for the worker (no separate
  `script-src blob:` is required in Chrome, Firefox or WebKit).
- **Shared transport and multi-CPU (optional):** without cross-origin isolation the
  worker uses message transport (`info.transport === "messages"`) and one CPU; asking
  for `cpus: 2` boots with `info.cpus === 1`. Add these headers to get
  `SharedArrayBuffer`, `transport: "shared"` and multiple CPUs (verified in Chrome,
  Firefox and WebKit):

  ```text
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  ```

  COEP also applies to third-party embeds/assets (they need CORP or CORS), so treat
  isolation as an opt-in deployment choice, not a requirement.
- **Custom network backends/policies** use `NetBackend`/`NetPolicy` closures on the
  page thread: auto transport runs them inline, while explicit `"worker"` fails with
  `E_UNSUPPORTED` (pass `transport: "inline"`). OPFS storages require the worker
  transport and reject custom network backends/policies with `E_UNSUPPORTED`; use
  the default IndexedDB backend for network-enabled browser machines. The default
  `net: "off"` / `"auto"` browser path runs in the worker.

For Node.js, use [`@nocket/node`](https://www.npmjs.com/package/@nocket/node) (SDK)
or [`@nocket/cli`](https://www.npmjs.com/package/@nocket/cli) (the `nocket` command).

Full documentation: https://github.com/mavec-ai/nocket

License: MIT. `dist/unkernel.wasm` and `dist/alpine.erofs` contain GPL-licensed
components from the pinned `unkernel` engine and Alpine Linux; see the repository's
[THIRD-PARTY.md](https://github.com/mavec-ai/nocket/blob/main/THIRD-PARTY.md) for
licenses and the source offer.
