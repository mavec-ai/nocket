---
"@nocket/core": minor
"@nocket/node": minor
"@nocket/web": minor
"@nocket/cli": minor
"@nocket/mcp": minor
---

`@nocket/web`: add opt-in OPFS storage alongside the default IndexedDB backend. `createWebNocket({ storageBackend: "opfs" })` uses engine-compatible OPFS extent disks for new storages/imports; `listStorages()` reports backend and OPFS ready/in-use/corrupt/missing-disk/orphan statuses; `removeStorage()` removes every IDB/OPFS artifact for a storage; `exportStorage()`/`importStorage(..., { backend })` support portable `.nocket` archives across IndexedDB, OPFS and Node with atomic generation staging and rollback; `migrateStorage(name, { onProgress })` and `createWebNocket({ migrateToOpfs: true, onStorageMigrationProgress })` copy an IndexedDB storage to OPFS one way with quota checks and snapshot-compatible disk identity. Metadata moves to record version 2 with legacy version 1 compatibility, new storages use unique disk generations, OPFS requires the worker transport/secure context/no custom net and fails with actionable `E_UNSUPPORTED` hints otherwise, and the core runtime passes an optional `{ customNet }` storage-open context for boot/restore. Browser tests cover Chrome/Firefox/WebKit persistent OPFS, WebKit private-like fallback, migration/rollback/legacy paths, cross-runtime archives and storage performance comparisons.
