# Web Worker Transport (Phase B) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Run `@nocket/web` kernels in a dedicated Web Worker by default (Phase B of the worker/OPFS research), keep IndexedDB storage/archives unchanged, and fall back to the inline transport when blob workers are unavailable or blocked.

**Architecture:** `createWebRuntime(options)` accepts `transport: "auto" | "worker" | "inline"`. In worker mode it calls `createKernel({ worker: true, ... })` with the same IDB disk specs and page-side mounts; storage probing/locks/commit/discard stay on the page. Auto mode probes blob module workers once, prefers the worker when no custom network backend is present, and retries inline on worker-start infrastructure failures. Core `Machine` API and storage format do not change.

**Tech Stack:** TypeScript, `unkernel@0.3.0-261211-8c60aa6`, Playwright browser tests (Chrome, Firefox, WebKit), Node unit tests, tsdown bundle, Changesets.

**Spec:** `docs/research/2026-12-19-browser-worker-opfs.md`

## Global Constraints

- Node 24.24.0 with JSPI: `export PATH="$HOME/.nvm/versions/node/v24.24.0/bin:$PATH"`; Bun 1.3.14; TS 5.9.3.
- Keep `Machine` semantics and `@nocket/core` API unchanged; only `@nocket/web` gains a transport option/factory.
- Do not implement OPFS or change storage/archive formats in this phase; archives must remain cross-compatible with Node.
- Default `transport: "auto"`: use worker when available; inline fallback for blob-worker CSP/sandbox failures and for custom `NetBackend`/policy networks.
- Explicit `transport: "worker"` must fail with `E_UNSUPPORTED` and an actionable hint when workers cannot be used; explicit `"inline"` must always work.
- No console errors/warnings in normal tests; liars/lint/typecheck/build/unit/VM/browser/demo/integration all green with zero warnings.
- Every production change starts with a failing test (TDD); no shortcuts or fake coverage.
- Docs/README are English; chat replies are Indonesian.

## Review Focus

- A CSP that blocks blob workers (`worker-src 'none'` or neither `worker-src`/`script-src` allowing blob): auto falls back inline without stranding a storage lock/pending DB; explicit worker returns a clear `E_UNSUPPORTED`.
- A worker that fails after the page created a pending storage DB: pending metadata/database is discarded, no leftover, and a later boot with the same name succeeds.
- `Machine.expose().fetch()` and host mounts (`/work` MemoryFs, custom mount) across the worker vsock boundary.
- Worker storage persistence/lock/commit/archive round-trips (IDB in worker, archive on page) and snapshot/restore.
- Custom `NetBackend`/policy with auto transport runs inline (network preserved) and explicit worker rejects clearly.

---

### Task 1: Worker capability probe and runtime transport option

**Files:**

- Create: `packages/web/src/worker.ts`
- Modify: `packages/web/src/runtime.ts`
- Modify: `packages/web/src/index.ts`
- Test: `packages/web/test/runtime.test.ts`

**Interfaces:**

- `export type WebTransport = "auto" | "worker" | "inline";`
- `export interface WebRuntimeOptions { transport?: WebTransport; }`
- `createWebRuntime(options?: WebRuntimeOptions): WebRuntime`
- `export function createWebNocket(options?: WebRuntimeOptions): { Machine: MachineConstructor }`
- `probeBlobWorker(): Promise<{ ok: true } | { ok: false; reason: string }>` in `worker.ts`

- [x] **Step 1: Write failing unit tests** in `packages/web/test/runtime.test.ts`:
  - `createWebRuntime({ transport: "bogus" })` throws an option error mentioning `auto`, `worker`, `inline`.
  - `createWebRuntime({ transport: "inline" })` returns runtime with `supports` unchanged and `storageController` helpers.
  - `createWebNocket` is exported from `src/index.ts` and returns a `Machine` constructor; `createWebMachine`-style explicit inline runtime boots outside a browser with `E_UNSUPPORTED` storage errors still working (no Worker in Node).
  - `createWebRuntime({ transport: "worker" })` with no `Worker` rejects `Machine.boot()` with `E_UNSUPPORTED` and hint mentioning `inline` / `worker-src blob:`.
- [x] **Step 2: Run tests and confirm RED** (`node --test packages/web/test/runtime.test.ts`).
- [x] **Step 3: Implement** `worker.ts` probe (blob module worker, timeout, revoke URL, terminate on all paths) and runtime transport selection:
  - Validate transport.
  - Cache one probe promise per runtime.
  - `inline` skips probe.
  - `auto`: if probe ok and no custom net -> `worker: true`; if probe fails or custom net -> inline (debug log when `NOCKET_DEBUG`).
  - `worker`: require probe ok and worker-compatible net; otherwise throw `MachineError("E_UNSUPPORTED", ...)` with hint to configure `worker-src blob:`/`script-src blob:` or use `createWebNocket({ transport: "inline" })`.
  - Retry inline in `auto` only for worker-start infrastructure failures (`BootError` worker start/error/exit patterns or worker-only `support` errors); rethrow real distro/storage/boot errors.
  - Discard pending storage exactly once on final failure; keep existing distro error wrapping and fallback-log storage detection for both modes.
- [x] **Step 4: Export `createWebNocket`, `WebTransport`, `WebRuntimeOptions` from `index.ts`**; keep default `Machine` singleton on `transport: "auto"`.
- [x] **Step 5: Run unit tests + typecheck + lint.**
- [x] **Step 6: Commit.**

### Task 2: Browser worker transport behavior

**Files:**

- Modify: `packages/web/test/browser.test.mjs`
- Possibly create: `packages/web/test/worker.test.mjs` if the suite grows too large; keep static checks in `browser.test.mjs`.

**Interfaces:**

- Default `Machine` boots `info.transport` `"messages"` (non-COI) or `"shared"` (COI); explicit inline boots `"inline"`.
- `createWebNocket` is exposed from the built bundle `dist/index.mjs`.

- [x] **Step 1: Update browser assertions and add worker coverage** (write/expect behavior before runtime changes when testable):
  - Default ephemeral suite: `transport: "messages"` in normal non-COI page; explicit inline machine boots with `transport: "inline"`, runs exec/fs/snapshot/restore, and stops cleanly.
  - Real `expose().fetch()`: start a tiny HTTP server in the guest (busybox httpd or equivalent verified in the base shell) and fetch a response through `endpoint.fetch()` in worker mode; close endpoint.
  - Custom mount (`mounts: { "/mnt/data": fs }`) readable/writable through worker (fs -> guest, guest -> fs, syncMounts).
  - Persistent storage in worker mode: create/write/lock/resume/snapshot-restore, archive export/import/remove, corrupt/orphan/missing/fallback paths adjusted for worker (no page-realm monkeypatch assumption in worker; keep inline fallback-failure test using explicit inline machine if needed, and cover worker failed-boot cleanup via a failing distro/storage scenario).
  - Worker infrastructure failure as a real worker (if reproducible in browser) or CSP fallback test in Task 3; ensure no leftover pending DB/metadata.
- [x] **Step 2: Run Chrome browser test and confirm RED on new assertions.**
- [x] **Step 3: Implement/fix runtime as needed; run Chrome, then Firefox and WebKit with `NOCKET_BROWSER=all`.**
- [x] **Step 4: Commit.**

### Task 3: CSP fallback and cross-origin isolation verification

**Files:**

- Modify: `packages/web/test/browser.test.mjs` (routes/headers for CSP + COI test pages)
- Modify: `apps/demo/test/demo.test.mjs` if demo assertions need updating
- Test: browser test assertions

- [x] **Step 1: Add browser test routes**:
  - `/csp-none.html`: `Content-Security-Policy: default-src 'self'; script-src 'self'; worker-src 'none'` (no inline script; test evaluates module import). Auto transport must fall back inline and work; explicit worker must reject `E_UNSUPPORTED` mentioning worker/inline, with no pending storage leftovers.
  - `/csp-blob.html`: CSP allowing scripts and `worker-src blob:`; default machine must boot with `transport: "messages"` (worker used).
  - `/coi.html`: COOP `same-origin` + COEP `require-corp`; verify worker transport `"shared"` and `cpus: 2` boots with `info.cpus === 2` (if engine/browsers support it on all three; otherwise document actual behavior with a precise assertion and hint), and without COI `cpus: 2` reports the engine's actual CPU limit (verify actual value).
- [x] **Step 2: Run all browsers; verify CSP violation console messages are only expected in the blocked-worker page (filter in that page's watcher), and no errors elsewhere.**
- [x] **Step 3: Commit.**

### Task 4: Page responsiveness measurement and accepted defaults

**Files:**

- Modify: `packages/web/test/browser.test.mjs` or add `packages/web/test/worker-perf.test.mjs` (browser measurement, prints table; asserts worker keeps page responsive while an inline boot in the same test is not required to fail).
- Modify: `docs/research/2026-12-19-browser-worker-opfs.md` status/results.

- [x] **Step 1: Add reliable measurement**: boot time (inline vs worker, base + Alpine if feasible) and page event-loop responsiveness during a CPU-bound guest loop (worker must deliver timer ticks while `exec` runs; assert worker event-loop gap below a conservative threshold, e.g. `< 250 ms`, and log numbers). Calibrate loop count from actual browser runs, not guesses.
- [x] **Step 2: Run Chrome/Firefox/WebKit, record measured numbers in research doc (as observed on this machine, not universal claims).**
- [x] **Step 3: Confirm default = worker with inline fallback; update docs accordingly.**
- [x] **Step 4: Commit.**

### Task 5: Documentation, changeset, full verification, PR

**Files:**

- Modify: `packages/web/README.md`, `docs/guides/persistence.md`, `docs/guides/network-policy.md`, `docs/superpowers/specs/2026-12-18-nocket-design.md` (only relevant browser sections), `docs/research/2026-12-19-browser-worker-opfs.md`
- Create: `.changeset/web-worker-transport.md` (minor for all fixed packages)

- [x] **Step 1: Document** default worker transport, `createWebNocket({ transport })`, CSP requirements (`worker-src blob:`, optional `script-src blob:` if needed verified), inline fallback, custom network/policy inline behavior, `info.transport` values, COOP/COEP optional headers for shared/multi-CPU, OPFS not included yet.
- [x] **Step 2: Add changeset** minor for `@nocket/core`, `@nocket/node`, `@nocket/web`, `@nocket/cli`, `@nocket/mcp` (fixed group).
- [x] **Step 3: Full verification:** `bun run check`, `NOCKET_BROWSER=all bun run test:browser`, `NOCKET_BROWSER=all bun run test:demo`, `bun run test:integration`, `bunx changeset status`, `npm pack --dry-run` for changed packages, inspect bundle static checks.
- [x] **Step 4: Commit, branch, push, PR, CI green, merge (no release version PR merge without the usual release discipline; new package trusted publisher already configured).**
