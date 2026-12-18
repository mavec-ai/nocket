# Research: browser persistence and hosted Alpine (`@nocket/web`)

**Date:** 2026-12-18
**Status:** implemented (IndexedDB storage + bundled same-origin Alpine image)
**Scope:** make `@nocket/web` persistent and capable of booting Alpine, without
changing the universal `@nocket/core` API.

## Outcome

- **Storage:** implemented in `packages/web/src/storage.ts` with IndexedDB data
  disks (`{ kind: "data", template: "bundled", name: "nocket.<storage>",
  version: "v1" }`), `localStorage` metadata (`nocket:storage:<name>`), Web
  Locks plus an in-tab held set, read-only IndexedDB probing before boot, and
  metadata commit only after the kernel booted and the disk verified. Engine
  fallback-to-memory logs are turned into `E_STORAGE`, so storage never
  silently degrades. `supports.storage` is now `true`; `inspect()`/`open()`
  mirror Node's validation and resume semantics. OPFS/worker hosting remains
  future work.
- **Alpine:** the engine release image is pinned in the repository at
  `distros/alpine-0.3.0-261211-8c60aa6.erofs` (SHA-256
  `562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc`) and
  copied to `dist/alpine.erofs` next to the browser bundle. `resolveDistro(
  "alpine")` returns `{ kind: "http", url: new URL("./alpine.erofs",
  import.meta.url).href, sha256 }`, so `@nocket/alpine` works out of the box
  when the package's `dist/` is served from the app's origin with **Range**
  support (206 / `Content-Range`). This sidesteps cross-origin header issues:
  `raw.githubusercontent.com` sends `Access-Control-Allow-Origin: *` but does
  not expose `Content-Range`, and GitHub release assets have no CORS at all.
  A CDN-hosted image still works through `template: { url }` if it exposes
  `Content-Range`; moving the default image to a nocket.dev CDN later is a
  one-constant change plus hosting the same file.
- **Tests:** the Chrome Playwright test covers named storage persistence across
  reload, `persist` naming/resume, snapshot/restore with storage, same-tab and
  cross-tab lock rejection, metadata/disk/orphan errors, the engine's fallback
  to an in-memory disk on a simulated quota failure (turned into `E_STORAGE`
  with cleanup), Alpine boot in the browser with persistent overlay, a failed
  first boot leaving no storage behind, and a Range-ignoring server failing with
  an `E_TEMPLATE` hint. `syncMounts()`, `maxOutputBytes` and snapshots are
  exercised on web too.

## What the pinned engine already provides

Inspected `unkernel@0.3.0-261211-8c60aa6` (`dist/_chunks/index.d.mts`,
`dist/web.d.mts`, README):

- **Persistent data disks in browsers.** `CreateKernelOptions.disks` accepts a
  `DataDiskSpec`:
  `{ kind: "data", template: "bundled", mode?: "persistent" | "snapshot",
  backend?: "idb" | "opfs", name?, version?, size?, snapshotLimit? }`.
  - `backend: "idb"` (default) stores the disk in IndexedDB and works inline on
    the page thread — which is how `@nocket/web` runs the engine today.
  - `backend: "opfs"` is faster but only works in a dedicated worker (inline it
    rejects with `OpfsUnavailableError`); supporting it would require hosting
    Nocket's engine in a worker.
  - The default store is database `kwdisk:<name>-<version>` (default name
    `"kwdata"`, version `"v1"`). `openDataDisk()`, `migrateDataDisk()`,
    `openHttpDisk()` and the disk helpers are exported from `unkernel/web`.
  - `mode: "persistent"` assumes the caller holds the one-tab lock;
    `mode: "snapshot"` is memory-only.
  - With a data disk attached, the Alpine root overlay lives in
    `/data/distros/alpine/`, so `apk add` changes persist across reboots — the
    same layout as the Node runtime.
  - `HttpDiskSpec.persist?: string` keeps an overlay for an HTTP distro image in
    IndexedDB (useful for `{ url }` custom images).
- **Distro images are not bundled in the browser.** `createKernel({ distro })`
  takes an HTTPS URL served with **Range** support; the image is read lazily.
  `fetchDistro()` (download + verify + cache) exists only on Node.
- **No CORS on GitHub release assets.** A `Range` request with an `Origin`
  header to
  `https://github.com/pithings/unkernel/releases/download/v0.3.0-261211-8c60aa6/alpine.erofs`
  redirects to `release-assets.githubusercontent.com` and returns no
  `Access-Control-Allow-Origin` header. Browsers therefore cannot use the
  GitHub release URL directly; a copy with CORS + Range must be hosted (for
  example `nocket.dev/distros/alpine.erofs`, or any CDN).
- Engine support for `WorkerKernel` exists (disks and network as worker
  options), which is the path to OPFS later, but `@nocket/web` today is
  deliberately inline and single-threaded.

## Gap analysis against `@nocket/core`

`Runtime.supports.storage` and `Runtime.storage` are the only storage hooks
core needs (`inspect(name)`, `open(name, create) → lease`). Everything else
(state resume/boot order, `E_STORAGE` mapping, lease release on stop/snapshot/
restore/reset) already works for any runtime. What `@nocket/web` lacks:

1. **Storage implementation** over IndexedDB:
   - Storage names validated by the same regex as Node.
   - Metadata (`name`, `base`, `template`, `createdAt`, `version: 1`) kept per
     origin (for example in `localStorage` or a small IndexedDB store), with
     the same validation/error semantics as the Node runtime (`E_STORAGE` for
     corrupt metadata, missing disk vs metadata, base/template mismatch).
   - A lock: Web Locks API (`navigator.locks.request(name, { ifAvailable })`)
     is the natural cross-tab primitive; it is released automatically when a
     tab closes. Fallback for browsers/contexts without Web Locks needs a
     documented policy (fail with `E_STORAGE`, or a lease with heartbeat).
   - `open()` returns `{ disks: [{ kind: "data", template: "bundled",
     backend: "idb", name: "nocket.<storage>", version: "nocket-v1" }], info,
     release }`. The engine's `mode: "persistent"` lock assumption is covered
     by our own Web Lock so two tabs/machines cannot share a disk.
   - `persist` storage names (`base`/`alpine`/`custom`) and resume semantics
     come from core unchanged.
   - Quota errors (`QuotaExceededError`) and private-mode failures should map
     to `E_STORAGE` / `E_UNSUPPORTED` with clear hints.
2. **Hosted Alpine image**:
   - Publish a verified `alpine.erofs` copy (from the pinned engine release,
     same SHA-256 as `distros.json`) on a CORS + Range enabled origin, and
     record its SHA-256 in `@nocket/web` (or fetch a small JSON index).
   - `resolveDistro("alpine")` in the web runtime then returns
     `{ kind: "http", url, sha256 }`; `@nocket/alpine` works in browsers with
     no API change. The browser still downloads the whole ~4 MB image, so
     show cached progress naturally.
   - Keep `template: { url }` as the override for self-hosted images.
3. **OPFS (later, optional)**:
   - Faster disk I/O, but requires running the kernel in a dedicated worker.
     That is an architectural change (worker bundling, message transport,
     `WorkerKernel`), not just a storage adapter. Start with IndexedDB inline;
     revisit OPFS when a worker host exists.

## Proposed implementation order

1. **Web storage (IndexedDB backend) + browser tests**:
   - Implement `RuntimeStorage` in `packages/web/src/runtime.ts` (or a new
     `storage.ts` module) using `localStorage` metadata + Web Locks + the
     engine's `{ kind: "data", template: "bundled", backend: "idb" }` spec.
   - Set `supports.storage = true`, expose `runtime.storage`.
   - Browser test (Playwright Chrome): boot `@nocket/base` with a named
     storage, write `/data/note.txt`, stop, reboot same storage, read it back;
     verify metadata/mismatch errors, second-tab lock rejection, and that
     requests survive a page reload within the same browser context.
2. **Hosted Alpine**:
   - Publish the image at a stable HTTPS URL with Range/CORS (nocket.dev or
     raw CDN), wire `resolveDistro("alpine")` for web, update docs and the
     browser test to boot `@nocket/alpine`, install a package, reload the page
     with the same named storage and verify the package persisted.
3. **Docs/demo**: web playground on nocket.dev showing persistent Alpine,
   update `@nocket/web` README support matrix and the platform table in the
   root README.

## Non-goals for the first browser-storage milestone

- OPFS / worker kernel hosting (a separate architectural milestone).
- Cross-origin sync or server-backed storage.
- Changing the two-template model; Alpine stays the same image, just fetched
  from a browser-reachable URL.
