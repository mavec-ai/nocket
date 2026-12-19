# Demo Storage Management & OPFS UI Implementation Plan

**Goal:** Update the static browser demo to dogfood `@nocket/web` 0.6.0: show kernel transport and actual storage backend, and add a storage management panel (list, export `.nocket`, import with backend choice, remove, one-way IndexedDB → OPFS migration with progress) with full browser coverage.

**Architecture:** Keep `apps/demo/app.mjs` dependency-free ESM importing only the built `./nocket/index.mjs` bundle. Add DOM structures in `index.html`, styles matching the existing dark terminal/editorial system, and accessible controls. Storage actions call the public `@nocket/web` helpers (`listStorages`, `exportStorage`, `importStorage`, `removeStorage`, `migrateStorage`) and refresh the rendered state after every mutation. Existing boot/note/reload/lock flows and selectors stay intact.

**Spec:** `docs/research/2026-12-19-browser-worker-opfs.md` (Phase C) and `packages/web/README.md` (storage backends).

## Global Constraints

- No framework/bundler in the demo; pure ESM + static assets.
- Existing demo tests/selectors keep passing (`fact-storage` reads `demo · IndexedDB` before migration, `fact-storage` updates to `demo · OPFS` after migration/boot).
- OPFS migration/import must surface `E_UNSUPPORTED` cleanly in ephemeral WebKit (private-like OPFS refusal) while preserving IndexedDB; Chrome/Firefox ephemeral contexts support OPFS and exercise success.
- No `innerHTML` with user/storage data; use `textContent`/DOM APIs. Destructive remove confirms via `window.confirm`.
- All engines green (`NOCKET_BROWSER=all`), no console errors, docs updated, deploy live and verify hosting headers/UI.

## Tasks

- [x] **Task 1: UI markup + state/render helpers.** Add transport fact (`#fact-transport`), update copy/footer, add `storage-panel` with backend support badge, `#storage-list`, import form (`#import-file`, `#import-name`, `#import-backend`, `#import-force`, `#import-button`), shared `#storage-status`. Refresh storage list on boot/stop/actions and update `fact-storage` backend label.
- [x] **Task 2: Actions + errors.** Implement delegated export (Blob download), import (file → options, backend selection), remove (confirm + list refresh + storageKnown reset), migrate (progress via `onProgress`, status, refresh), OPFS API support badge probe. Show typed errors with hints; log actions.
- [x] **Task 3: Tests.** Extend `apps/demo/test/demo.test.mjs`: transport/storage facts, initial list; export download header validation; import as new name + remove via UI; migrate behavior per engine (Chrome/Firefox success and OPFS note persistence across boot; WebKit ephemeral clean `E_UNSUPPORTED` + IDB intact); OPFS import error on WebKit; no console errors.
- [x] **Task 4: Docs + verification + deploy.** Update `apps/demo/README.md`, root README demo bullet; run `bun run check`, `NOCKET_BROWSER=all bun run test:demo`, browser suite, integration; commit/PR/CI/merge. The existing Vercel Hobby team was blocked by Vercel fair-use limits (`DEPLOYMENT_DISABLED`), so add a GitHub Pages workflow, deploy <https://mavec-ai.github.io/nocket/>, and verify HTTP 206 Range, `text/javascript`/`application/wasm` MIME types, and the live boot/note/export/import/remove flow in Chrome, Firefox and WebKit.
