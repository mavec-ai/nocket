# @nocket/web

## 0.6.0

### Minor Changes

- 2147814: `@nocket/web`: add opt-in OPFS storage alongside the default IndexedDB backend. `createWebNocket({ storageBackend: "opfs" })` uses engine-compatible OPFS extent disks for new storages/imports; `listStorages()` reports backend and OPFS ready/in-use/corrupt/missing-disk/orphan statuses; `removeStorage()` removes every IDB/OPFS artifact for a storage; `exportStorage()`/`importStorage(..., { backend })` support portable `.nocket` archives across IndexedDB, OPFS and Node with atomic generation staging and rollback; `migrateStorage(name, { onProgress })` and `createWebNocket({ migrateToOpfs: true, onStorageMigrationProgress })` copy an IndexedDB storage to OPFS one way with quota checks and snapshot-compatible disk identity. Metadata moves to record version 2 with legacy version 1 compatibility, new storages use unique disk generations, OPFS requires the worker transport/secure context/no custom net and fails with actionable `E_UNSUPPORTED` hints otherwise, and the core runtime passes an optional `{ customNet }` storage-open context for boot/restore. Browser tests cover Chrome/Firefox/WebKit persistent OPFS, WebKit private-like fallback, migration/rollback/legacy paths, cross-runtime archives and storage performance comparisons.

### Patch Changes

- Updated dependencies [2147814]
  - @nocket/core@0.6.0

## 0.5.0

### Minor Changes

- aceb44e: `@nocket/web`: run kernels in a dedicated Web Worker by default (`transport: "auto"`) with an inline page-thread fallback when blob workers are blocked by CSP or unavailable. Add `createWebNocket({ transport })` for explicit `"worker"`/`"inline"` selection, reject explicit worker failures with actionable CSP/inline hints, keep IndexedDB storage and `.nocket` archives page-managed and compatible with Node, run custom `NetBackend`/policy closures inline, and document/test CSP `worker-src blob:` plus optional COOP/COEP shared transport and multi-CPU support in Chrome, Firefox and WebKit. OPFS storage remains Phase C (not in this release).

### Patch Changes

- Updated dependencies [aceb44e]
  - @nocket/core@0.5.0

## 0.4.0

### Minor Changes

- 72578e4: Add `@nocket/mcp`, a stdio MCP sandbox server for AI agents (`nocket-mcp`) with safe-by-default config, serialized tools (`sandbox_status`, `sandbox_boot`, `sandbox_stop`, `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`), idle auto-stop and clean shutdown. Add persistent-storage management and portable `.nocket` backup archives: `nocket storage list|remove|export|import` (plus `listStorages`, `removeStorage`, `exportStorage`, `importStorage` from `@nocket/node/runtime` and `@nocket/web`), using a versioned sparse kwsparse+SHA-256 archive shared by Node and the browser. Research worker-hosted kernels and OPFS storage in `docs/research/2026-12-19-browser-worker-opfs.md`.

### Patch Changes

- Updated dependencies [72578e4]
  - @nocket/core@0.4.0

## 0.3.0

### Minor Changes

- b996ad6: Add browser persistent storage and the bundled Alpine template. Named storages now use engine IndexedDB data disks (`kwdisk:nocket.<name>-v1`) with `localStorage` metadata and exclusive Web Locks, so files survive page reloads and conflicts are reported as `E_STORAGE` instead of silently falling back to memory. `@nocket/alpine` boots the pinned engine image shipped as `dist/alpine.erofs` next to the browser bundle (the static host must support HTTP Range requests), so `Machine.boot({ template: "@nocket/alpine", storage: { name } })` works out of the box in the browser. `supports.storage` is now `true` on `@nocket/web`.

### Patch Changes

- @nocket/core@0.3.0

## 0.2.1

### Patch Changes

- 56b7d22: Add deterministic host-mount synchronization (`Machine.syncMounts()`), bound `exec()` output with `ExecOptions.maxOutputBytes`, expose per-instance Node runtimes via `createNode({ cacheDir })`, report `mounts` and `supports` in `Machine.info`, add CLI `--allow`/`--deny` network-policy flags, and document sandbox, persistence, and network recipes.
- Updated dependencies [56b7d22]
  - @nocket/core@0.2.1
