# Web demo on Vercel + cross-browser tests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Ship a static, persistent Alpine demo ready for Vercel and prove `@nocket/web` in Chromium, Firefox and WebKit.

**Architecture:** The demo is a small static site under `apps/demo/` built into `apps/demo/dist/` (gitignored): its own HTML/CSS/module plus a copy of `packages/web/dist` under `nocket/`, so `index.mjs` resolves `unkernel.wasm` and `alpine.erofs` next to itself. `vercel.json` runs `bun run build:demo` and serves `apps/demo/dist`. Browser tests share one Playwright launcher (`NOCKET_BROWSER=chrome|chromium|firefox|webkit|all`) and run the existing bundle suite plus a demo suite in every engine.

**Tech Stack:** Node 24.24, Bun 1.3.14, `playwright-core@1.66.1` (Chrome/Chromium, Firefox, WebKit), static ESM, IndexedDB/Web Locks inside `@nocket/web`, Vercel static hosting.

**Spec:** this plan + the Vercel demo decisions in the 2026-12-19 discussion (README `Demo` + `docs/superpowers/specs/2026-12-18-nocket-design.md`).

## Global Constraints

- No new runtime dependency; demo uses the published-style `@nocket/web` browser bundle unchanged.
- All repo/product text and demo UI in English; no external network assets/fonts.
- Static hosting must answer `Range` with `206` + `Content-Range`; test with curl after deploy.
- Every browser target must pass with zero page errors/console errors and zero skipped checks.
- `bun run check`, `NOCKET_BROWSER=all bun run test:browser`, `bun run test:demo`, and `bun run test:integration` must pass.

## Review Focus

- Demo note must survive a full page reload (`sync` before reload; stop releases the Web Lock).
- Opening the demo in a second tab while the first holds `storage: "demo"` shows a readable `E_STORAGE` state, not an unhandled error.
- A Range-less server shows a readable `E_TEMPLATE` state in the demo.
- Static server rejects traversal/malformed percent escapes and supports HEAD, open-ended, suffix, invalid 416 ranges.
- Vercel config output directory and build command match what `apps/demo/build.mjs` produces; no build artifact committed.

---

### Task 1: Shared Playwright launcher + multi-browser bundle test

**Files:**

- Create: `packages/web/test/browser-launch.mjs`
- Modify: `packages/web/test/browser.test.mjs`
- Modify: `.github/workflows/ci.yml`

- [x] Add `resolveBrowserTargets()` + `launchBrowser(target)` (`chrome`, `chromium`, `firefox`, `webkit`, `all`).
- [x] Wrap existing bundle test in a per-target suite; server created once; failures collected per target.
- [x] Run Chrome suite to confirm no regression; then Firefox and WebKit after `node node_modules/playwright-core/cli.js install firefox webkit`; fix real browser differences only.
- [x] CI: `NOCKET_BROWSER=all bun run test:browser` after installing Firefox + WebKit with deps.

### Task 2: Static demo + build + Range server + Vercel config

**Files:**

- Create: `apps/demo/index.html`, `apps/demo/styles.css`, `apps/demo/app.mjs`, `apps/demo/build.mjs`, `apps/demo/serve.mjs`, `apps/apps/demo/README.md`, `apps/demo/package.json`
- Create: `vercel.json`
- Modify: root `package.json` (`build:demo`, `demo`, `test:demo`), `.github/workflows/ci.yml`
- Delete: `examples/web.html`; update references in README/spec

- [x] Demo boots `@nocket/alpine` with `storage: { name: "demo" }`, shows machine manifest, saves/reads `/home/user/note.txt` with `sync`, reloads the page, supports Stop/Boot (resume without template) and shows typed errors with retry.
- [x] `apps/demo/build.mjs` copies static source + `packages/web/dist` into `apps/demo/dist/nocket/`; verifies `index.mjs`, `unkernel.wasm`, `alpine.erofs` and hashes.
- [x] `apps/demo/serve.mjs` exports `createStaticServer` (Range 206/416, ETag/Last-Modified, HEAD, MIME, traversal safe) and runs a local preview.
- [x] `vercel.json`: install Bun frozen lockfile, `buildCommand: bun run build:demo`, `outputDirectory: apps/demo/dist`, explicit JS/wasm MIME headers.

### Task 3: Demo tests (server unit + browser on all engines)

**Files:**

- Create: `apps/demo/test/server.test.mjs`, `apps/demo/test/demo.test.mjs`
- Modify: root `package.json`, `turbo.json` if needed, CI

- [x] Server unit tests: 200/206/416, suffix/open-ended/invalid ranges, HEAD, MIME, traversal, 405, ETag stability.
- [x] Browser demo test per target: Alpine boots from `nocket/alpine.erofs`, note save `sync`s, reload persists, stop/resume without template works, second tab gets `E_STORAGE` UI, Range-less alpine route shows `E_TEMPLATE`, no console/page errors.
- [x] Demo test asserts copied `alpine.erofs` SHA-256 matches the web bundle's pinned constant.

### Task 4: Docs, verification, PR

- [x] README: demo quickstart, Vercel deploy/verification steps, browser test matrix, project layout; `packages/web/README.md` verified-browser note; spec layout/testing updates; `apps/demo/README.md`.
- [x] Run `bun run lint`, `typecheck`, `build`, `test:unit`, `test:vm`, `NOCKET_BROWSER=all bun run test:browser`, `bun run test:demo`, `bun run test:integration`; local curl Range check via `apps/demo/serve.mjs`.
- [x] Commit on a feature branch, open PR, wait green CI, merge. Report Vercel credential blocker if deployment cannot be executed from this machine.
