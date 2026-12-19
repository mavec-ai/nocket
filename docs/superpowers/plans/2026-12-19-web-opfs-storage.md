# Web OPFS Storage (Phase C) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Add an opt-in OPFS storage backend for `@nocket/web` with page-managed list/remove/export/import, explicit IDB→OPFS migration (progress, quota mapping, snapshot compatibility), automatic migration on boot behind an explicit option, IDB fallback/default compatibility, and browser coverage across Chrome/Firefox/WebKit (including WebKit private-like ephemeral OPFS refusal and persistent-context OPFS support).

**Architecture:** Keep the `Machine`/`BootOptions`/archive format unchanged. `createWebNocket({ storageBackend: "idb" | "opfs", migrateToOpfs, onStorageMigrationProgress })` selects backend for new storages; existing records keep their backend unless boot migration is explicitly requested. Storage metadata moves to record version 2 (`backend`, `diskName`, `diskVersion`) while still parsing legacy version 1 IDB records. New storages/imports get a unique disk generation (`v1@<16 hex>`); legacy/migrated disks keep `v1` so snapshot disk identity matches. A new `packages/web/src/opfs.ts` codec reads/writes engine-compatible OPFS extent files + `meta` header on the page thread; migration reuses `IdbStore` reads + OPFS writer preserving the source disk id/uid/gen. Core passes an optional `{ customNet }` context to `RuntimeStorage.open` so web can reject OPFS with custom-net inline boots before migrating/creating anything.

**Tech Stack:** TypeScript, unkernel 0.3.0-261211-8c60aa6 (`OPFS_EXTENT`, `dataDiskInfo`, `IdbStore`, `isZeroBlock`, header format `KWOPFSH1`), Playwright persistent contexts, Node unit tests, tsdown, Changesets.

**Spec:** `docs/research/2026-12-19-browser-worker-opfs.md` (Phase C)

## Global Constraints

- Node 24.24.0 JSPI PATH; Bun 1.3.14; TS 5.9.3.
- `@nocket/core` public `Machine`/`BootOptions` API unchanged; only optional internal `RuntimeStorage.open` context.
- Archive format `NOCKET-STORAGE-BACKUP 1` unchanged; Node↔browser archives compatible in every backend direction.
- Default `storageBackend` stays `"idb"` (works inline/worker/CSP-blocked/WebKit private-like contexts and with custom `NetBackend`); OPFS is explicit opt-in and must fail clearly (`E_UNSUPPORTED` capability, `E_STORAGE` data/quota/lock) without leaving leftovers. IDB fallback remains for unavailable OPFS.
- No silent data migration; only explicit `migrateStorage(name, { onProgress })` or `migrateToOpfs: true` runtime option. Migration preserves disk identity (`diskName-diskVersion`), uid and gen so pre-migration snapshots still restore.
- Validate archives fully before touching any existing storage; forced imports stage a new generation and swap metadata only after the new disk is complete; failures clean staging and leave the old storage intact.
- Every production change has a failing test first; lint/typecheck/build/unit/VM/browser/demo/integration all green with zero warnings/errors; docs English, chat Indonesian.

## Review Focus

- Legacy version-1 metadata and `kwdisk:nocket.<name>-v1` DBs still boot/export/list/remove after upgrade; new v2 records with generation IDs are parsed strictly and old SDKs reject them instead of misreading.
- OPFS unavailable (WebKit ephemeral/private-like, insecure context, browser refusal) and CSP-blocked workers: default IDB still works; OPFS opt-in/migration/import fail with `E_UNSUPPORTED` + actionable hint; no metadata/OPFS/IDB leftovers.
- Custom `NetBackend`/policy + OPFS (new or existing or `migrateToOpfs`) fails before touching storage; IDB + custom net keeps working inline.
- Failed forced import (corrupt archive and simulated write/quota failure after validation) leaves existing OPFS and IDB storages readable, metadata unchanged, staging generation removed.
- Snapshot taken on IDB storage restores after migration to OPFS; migration progress/quota errors map cleanly; export/import/list/remove cover orphans, incomplete OPFS headers/extents, legacy tombstones and multi-generation stale dirs.
- WebKit OPFS tests use a persistent browser context (ephemeral WebKit refuses `navigator.storage.getDirectory()`), and a private-like context verifies graceful fallback.

---

### Task 1: Core storage-open context for custom network boots

**Files:** `packages/core/src/runtime.ts`, `packages/core/src/machine.ts`, `packages/core/test/helpers/fake-runtime.ts`, `packages/core/test/machine-boot.test.ts`

**Interfaces:**

- `export interface RuntimeStorageOpenContext { readonly customNet: boolean; }`
- `RuntimeStorage.open(name: string, create: StorageCreate, context?: RuntimeStorageOpenContext): Promise<RuntimeStorageLease>`

- [x] **Step 1:** Add failing core test that booting with a custom `NetBackend` or policy+build default net passes `customNet: true` to `storage.open` (boot + restore), while default/off net passes false.
- [x] **Step 2:** Run core unit test RED.
- [x] **Step 3:** Implement optional third argument; compute `customNet` from `boot.net`/`boot.policy`/`runtime.defaultNet`; pass in `prepareRuntimeState` and restore. Update fake runtime to record context.
- [x] **Step 4:** Run core unit tests + typecheck; commit.

### Task 2: OPFS codec + metadata v2/generation + storage backend plumbing

**Files:** Create `packages/web/src/opfs.ts`; modify `packages/web/src/storage.ts`, `packages/web/src/index.ts`, `packages/web/src/runtime.ts`; tests `packages/web/test/runtime.test.ts`, browser suite.

**Interfaces:**

- `WebStorageBackend = "idb" | "opfs"`; `WebStorageInfo extends StorageInfo { backend?: WebStorageBackend }`
- `WebStorageRecord { version: 2, name, base, template, createdAt, backend, diskName, diskVersion }` (internal; v1 legacy parsed as backend idb, `nocket.<name>`, `v1`)
- Disk generation version: `v1@<16 lowercase hex>`; legacy/migrated `v1`; diskName always `nocket.<name>`; parse disk ids `^nocket\.(<name>)-v1(@[0-9a-f]{16})?$`
- `opfs.ts`: OPFS dir helpers, header slot encoder (KWOPFSH1 + CRC32 + seq slot), `readOpfsBlocks(diskId, size, onBlock)` (engine-compatible extent reader/validator), `writeOpfsDisk(diskId, {identity,size,uid?,gen?,origin?,from?,blocks})` (streaming extent writer + meta-last), `removeOpfsDiskDirectory(diskId)`.
- `createWebStorage(options)` with `backend` default `"idb"`, `migrateToOpfs`, `onMigrationProgress`, `checkOpfsReady`.
- Unit tests for runtime option validation (`storageBackend`/`migrateToOpfs`/callback).
- Browser tests: OPFS new storage boot/write/stop/resume/list/in-use lock/snapshot-restore; inline/CSP/no-OPFS/custom-net OPFS rejection with no leftovers; legacy v1 metadata still works.

- [x] **Step 1:** Write failing unit tests for new runtime options; write failing browser assertions for OPFS boot/resume/rejection (or add after harness); run RED.
- [x] **Step 2:** Implement `opfs.ts` (CRC header, extent read/write, dir removal) and refactor `storage.ts` records/generation/probe/commit/discard/open/error mapping.
- [x] **Step 3:** Update runtime option handling, `checkOpfsReady` (transport/worker probe + `opfsBlocker`/`opfsAvailable`), storage controller wiring; update defensive kernel OPFS+inline/custom-net rejection.
- [x] **Step 4:** Run unit + Chrome/Firefox browser tests; then WebKit persistent harness for OPFS.
- [x] **Step 5:** Commit.

### Task 3: OPFS management + portable archive round-trips + atomic imports

**Files:** `packages/web/src/storage.ts`, `packages/web/src/storage-archive.ts` if helpers needed, `packages/web/test/browser.test.mjs`.

**Interfaces:**

- `WebStorageImportOptions extends StorageImportOptions { backend?: WebStorageBackend }`
- `WebStorageImportResult extends StorageImportResult { backend: WebStorageBackend }`
- list includes OPFS orphans/in-use/corrupt/missing with backend tag; remove deletes all artifacts for name (IDB legacy+generations+tombstones, OPFS dirs, metadata) and returns removed labels; export reads OPFS extents or IDB via dynamic disk id; import validates first, stages new generation in target backend, swaps metadata, cleans old artifacts best-effort, rolls back staging on failure.

- [x] **Step 1:** Add failing browser tests: OPFS list statuses/orphan/corrupt/remove; export OPFS→Blob; import to IDB/OPFS with cross reads; conflict/force; corrupt archive leaves OPFS intact; simulated staging failure (patch IDB put/OPFS writer or quota) leaves forced target intact and removes staging; cross-backend legacy cleanup.
- [x] **Step 2:** Implement list/discovery/remove/export/import with atomic staging + quota mapping.
- [x] **Step 3:** Run Chrome/Firefox + WebKit persistent OPFS browser tests.
- [x] **Step 4:** Commit.

### Task 4: IDB→OPFS migration (helper + boot option) with progress/quota/snapshot compatibility

**Files:** `packages/web/src/storage.ts`, `packages/web/src/runtime.ts`, `packages/web/src/index.ts`, browser tests.

**Interfaces:**

- `migrateStorage(name, { onProgress? })` exported from `@nocket/web`; `WebStorageMigrationProgress { name, done, total }`, `WebStorageMigrationResult { name, from:"idb", to:"opfs", blocks, bytes, diskName, diskVersion, uid, gen }`
- Runtime options `storageBackend?: "idb" | "opfs"` (default `"idb"`), `migrateToOpfs?: boolean` (default false), `onStorageMigrationProgress?: (progress) => void`.
- `migrateStorageLocked`: validate source IDB; check OPFS ready; keysOnly need-bytes + `navigator.storage.estimate()` quota check; stream blocks via `IdbStore.range` into OPFS writer preserving diskId/uid/gen; update metadata v2 (restore old on failure, remove OPFS dir on failure); delete old IDB DB after metadata commit best-effort. Boot migration runs only when `migrateToOpfs` true and context customNet false; customNet errors before migration; existing v1 metadata migrates too.

- [x] **Step 1:** Add failing browser tests: migrate IDB→OPFS files persist + progress events; snapshot-on-IDB restores after migration; migrate in-use/already-opfs/missing errors; quota estimate failure leaves IDB intact; boot migration with `migrateToOpfs: true` (existing IDB only; new storages honor storageBackend), progress callback; custom-net boot migration rejects without touching IDB; inline/CSP rejects.
- [x] **Step 2:** Implement migration helper + boot option + error mappings + metadata atomicity.
- [x] **Step 3:** Run all browsers (persistent context for WebKit OPFS suite).
- [x] **Step 4:** Commit.

### Task 5: OPFS perf comparison, private-window fallback, docs/plan/research, changeset, full verification, PR

**Files:** `packages/web/test/browser-launch.mjs` (persistent context helper if needed), `packages/web/test/browser.test.mjs`, docs (`packages/web/README.md`, root README, `docs/guides/persistence.md`, `docs/guides/network-policy.md`, design spec, research doc), `.changeset/web-opfs-storage.md`, plan checkboxes.

- [x] **Step 1:** Browser perf section comparing IDB vs OPFS storage: measured boot, write/read of multi-MiB file + sync with correctness assertions + printed `storagePerf`; record observed results in research doc. Default decision: keep `"idb"` default (compatibility/custom-net/CSP/WebKit private) and document rationale; OPFS opt-in explicit.
- [x] **Step 2:** WebKit real ephemeral/private-like OPFS refusal test (default IDB works; OPFS opt-in E_UNSUPPORTED hint; no leftovers), plus persistent-context OPFS full suite across all engines.
- [x] **Step 3:** Docs: new cookie/API (`storageBackend`, `migrateToOpfs`, `migrateStorage`, onStorageMigrationProgress, metadata v2/generation disk ids, legacy v1 support, OPFS unsupported contexts/custom net, archive compatibility, removed labels). Research doc Phase C update/answers/default decision/remaining limits. Design spec updates. Changeset minor fixed 5 packages.
- [x] **Step 4:** Full verification (`bun run check`, `NOCKET_BROWSER=all bun run test:browser`, `NOCKET_BROWSER=all bun run test:demo`, integration with retries/DNS workaround, changeset status, pack dry-run) and fix any failure.
- [x] **Step 5:** Branch, commit, push, PR, CI green, merge; release version PR → 0.5.0→0.6.0 verify npm/provenance/fresh install; README status PR merge + main CI.
