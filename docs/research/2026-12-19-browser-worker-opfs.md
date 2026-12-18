# Research: worker-hosted kernel and OPFS storage for `@nocket/web`

**Date:** 2026-12-19
**Status:** Phase B implemented (worker-hosted kernel with IndexedDB storage and
inline fallback); Phase C (OPFS storage) is proposed and not implemented.
**Scope:** decide whether and how `@nocket/web` should move the unkernel kernel
into a dedicated Web Worker and use OPFS for persistent data disks, without
changing the universal `@nocket/core` `Machine` API.

## Phase B implementation update (2026-12-19)

Implemented in `@nocket/web` without changing `@nocket/core` or the storage/archive
formats:

- `createWebRuntime({ transport })` accepts `"auto"` (default), `"worker"` or
  `"inline"`. `createWebNocket({ transport })` is the public factory; the default
  `Machine` singleton uses `"auto"`. `info.transport` reports `"messages"` (normal
  worker), `"shared"` (cross-origin isolated worker) or `"inline"`.
- `packages/web/src/worker.ts` probes a blob module worker once per runtime. Auto
  mode uses the worker when the probe succeeds and no custom network backend/policy
  is present; otherwise it runs inline. Explicit `"worker"` rejects with
  `E_UNSUPPORTED` and a hint naming `worker-src blob:` and
  `createWebNocket({ transport: "inline" })`. A worker that fails to start is
  retried inline in auto mode; real distro/storage/boot errors are not retried.
- Pending storage books are discarded on final failure in either transport; storage
  probes, Web Locks, metadata, commit/discard and `.nocket` archives stay on the page
  thread and operate on the same IndexedDB disk the worker attaches.
- Custom `NetBackend`/policy closures run on the inline transport (auto picks it;
  explicit `"worker"` rejects with `E_UNSUPPORTED`). The default browser
  network-off / `net: "auto"` path runs in the worker.

Verified with the browser suites in system Chrome, Playwright Firefox 162 and WebKit
27.2 on 2026-12-19:

- Base and bundled Alpine boot, `exec`/`spawn`/`fs`, default `/work` and custom
  `MemoryFs` mounts, `syncMounts`, `expose().fetch()` against a real guest HTTP
  server, snapshots/restore and reset all work through `WorkerKernel` with no extra
  worker asset (the engine's self-contained bundle carries the blob worker).
- Persistent storages work end to end in the worker: create/write/lock/resume,
  snapshot-restore, corrupt/orphan/missing-disk errors, failed boot cleanup,
  list/remove/export/import and `.nocket` archives. The page-realm IDB monkeypatch
  only applies to explicit inline mode; worker failed-boot cleanup is covered through
  a real failing Alpine boot.
- **CSP:** with `worker-src blob:` and `script-src 'self' 'wasm-unsafe-eval'`, the
  worker boots with `transport: "messages"` and no console errors. A separate
  `script-src blob:` was not needed. With `worker-src 'none'`, auto falls back
  inline (including storage persistence), stores no leftovers for a rejected
  explicit worker boot, and explicit `"worker"` fails with `E_UNSUPPORTED`; only the
  expected CSP violation messages appear in the console.
- **COOP/COEP:** with `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`, the worker uses `"shared"` transport
  and `Machine.boot({ cpus: 2 })` reports `info.cpus === 2` (`nproc` = 2) in all
  three engines. Without isolation the same boot limits actual CPUs to 1;
  `info.transport` stays `"messages"`.
- **Observed timings** (single run per engine on this machine, localhost static
  server; boot is `Machine.boot()` on base / Alpine; CPU load is a 1 s guest
  `timeout 1 yes > /dev/null` loop; timer samples every 5 ms):

  | Engine  | boot base inline / worker (ms) | boot Alpine inline / worker (ms) | CPU load timer ticks inline / worker | max page gap inline / worker (ms) |
  | ------- | ------------------------------ | -------------------------------- | ------------------------------------ | --------------------------------- |
  | Chrome  | 50 / 54                        | 57 / 60                          | 25 / 207                             | 43 / 6                            |
  | Firefox | 384 / 224                      | 230 / 207                        | 53 / 215                             | 31 / 14                           |
  | WebKit  | 50 / 49                        | 48 / 72                          | 53 / 140                             | 23 / 10                           |

  Worker boot matches inline boot within normal local variance; the worker keeps the
  page event loop much jitter-free during guest CPU load (~3–7× more timer ticks,
  lower maximum gap). These are local observations, not universal benchmarks; OPFS
  end-to-end performance is still unmeasured (Phase C).

## What the pinned engine already provides

Inspected `unkernel@0.3.0-261211-8c60aa6` (`dist/web.d.mts`,
`dist/_chunks/index.d.mts`, `dist/web.mjs`, README sections "Disks", "Run it in
a worker", and "Boot options and helpers"):

- **Worker kernel:** `createKernel({ worker: true, ... })` returns a
  `WorkerKernel` implementing the same `KernelHandle` surface used by
  `@nocket/core`: `exec`, `spawn`, `snapshot`/restore, `stop`, `exited`,
  `connect(port)`, `fetch(...)`, mounts through the host-side vsock server,
  console, devices and stats. Disks and network must be given as specs (not
  closures) so the worker can build them. The engine starts the worker from an
  inline blob URL (`new Worker(...)`), so the existing self-contained bundle
  already carries the worker source; no extra asset is needed.
- **Transports:** `shared: true` uses `SharedArrayBuffer` rings for console,
  evdev input and frames; it needs a cross-origin isolated page (COOP
  `same-origin` + COEP `require-corp` over HTTPS/localhost). Without isolation
  the worker still runs but falls back to message transport (console input and
  device traffic are handled when the kernel yields, up to ~20 ms latency while
  busy).
- **Multi-CPU:** `cpus > 1` additionally requires shared memory and a worker
  (`webCpuBlocker()`: "shared memory needs a cross-origin isolated page … a CPU
  blocks while it waits for another … run the kernel in a worker"). Without
  isolation the guest boots anyway with fewer CPUs and a `cpuLimit` reason.
- **OPFS data disks:** `{ kind: "data", template: "bundled", backend: "opfs" }`
  stores the overlay as extent files in OPFS
  (`navigator.storage.getDirectory()/kwdisk/...`). It only works inside a
  dedicated worker because it relies on `FileSystemSyncAccessHandle`.
  `openDataDisk({ backend: "opfs" })` and `migrateDataDisk()` reject outside a
  worker with `OpfsUnavailableError` / a blocker message; OPFS also needs a
  secure context. `migrateDataDisk()` copies IndexedDB blocks to OPFS in
  batches (with a quota check), keeps the uid/write generation so snapshots
  survive, fences the IndexedDB identity, and is one-way;
  `clearMovedDataDisk()` removes the old IndexedDB blocks afterwards.
  `dataDiskInfo()` and `resetDataDisk()` can inspect/clear without opening the
  kernel; `dataDiskInfo` works on the page thread without a worker.
- **Worker + snapshots:** `WorkerKernel` supports snapshots and restore;
  `transferRestore` can move a large memory buffer instead of copying it.
  Taking a snapshot while host file systems are mounted waits for disks to be
  durable and mounts to be saved (engine note).
- **Worker network:** worker mode expects a network spec. Function/closure
  backends such as a custom `NetBackend` or `wispBackend` must be checked
  against the worker boot-spec list; the default browser network is off, so
  the common case needs no network spec.

## `@nocket/web` shape before Phase B

- `createWebRuntime()` is inline: `createKernel()` runs the kernel on the page
  thread. `storage.ts` stores metadata in `localStorage`, locks with Web Locks
  (+ an in-realm held set), probes IndexedDB, and passes
  `{ kind: "data", template: "bundled", name: "nocket.<name>", version: "v1" }`
  to the kernel. Boot commits metadata only after the kernel returns; failed
  boots discard the temp database.
- Core `Machine` drives `exec`/`spawn`/`shell`/`snapshot`/`restore`/`reset`/
  `expose` through `KernelHandle` methods, and mounts `MemoryFs`/host `Fs`
  objects as `/work` or user mounts. Those objects and callbacks live on the
  page thread; worker mode still serves mounts on the page thread over vsock.
- Storage backup/export (`storage-archive.ts`, added in 0.3.x) reads/writes
  IndexedDB records directly via `IdbStore` and the kwsparse format. OPFS
  disks use extent files, not IndexedDB, so backup/import must be adapted
  before OPFS becomes the default.

## Options compared

| Option                               | What changes                                                                                                                                                                    | Pros                                                                                                                                            | Costs / risks                                                                                                                                                                                                                                                                                                                          | Verdict                                                    |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **A. Stay inline**                   | none                                                                                                                                                                            | already proven in Chrome/Firefox/WebKit, simple, works without COOP/COEP or Workers                                                             | UI stalls while guest CPU is busy; single CPU; IndexedDB disk slower on heavy writes                                                                                                                                                                                                                                                   | keep as fallback                                           |
| **B. Worker first, IndexedDB disks** | `@nocket/web` boots `createKernel({ worker: true })` with the same IDB disk specs; storage probe/locks/commit stay on the page; maybe expose `transport?: "inline" \| "worker"` | UI stays responsive; one-CPU worker works without COI (message transport); no storage format change; all existing archive/management code works | need to keep `Worker`/`Blob` CSP-compatible; engine's inline worker may need `unsafe-blob`/`worker-src blob:` CSP allowance; test snapshots/mounts/`expose`/`exec` on all three engines; errors/teardown when worker dies; `createKernel` option shape differs from inline (specs) and `options.mounts`/network must still map cleanly | **do this first (spike, then opt-in/default)**             |
| **C. Worker + OPFS default**         | storage switches to `backend: "opfs"`, one-way `migrateDataDisk()` for existing IDB disks, OPFS-aware list/remove/export/import, reset paths                                    | synchronous file I/O in worker (engine says several times faster than IDB), no main-thread disk stalls                                          | OPFS requires secure context + Worker; migration is one-way and needs a worker to run (`migrateDataDisk`) or a small migration worker; multi-tab/Web Lock rules must fence both backends; Swift/Safari and private windows differences; export/import codec must read/write OPFS extent files; bigger test matrix and rollback story   | after B is green, behind a flag then default               |
| **D. Worker + COOP/COEP everywhere** | add `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp` to hosted demo/app                                                                 | enables shared transport and `cpus > 1`                                                                                                         | COEP breaks third-party embeds/assets without CORP/CORS; hosting docs/deploy config must change; not under Nocket's control for self-hosters                                                                                                                                                                                           | document as optional deployment mode, not required for B/C |

## Recommended plan (phased, each phase independently shippable)

1. **Spike B (worker + IDB) — DONE:** implemented `transport: "auto" | "worker" |
   "inline"` with a cached blob-worker probe, page-side storage/mounts/archives,
   CSP fallback and explicit-worker errors; verified in Chrome, Firefox and WebKit
   (see the Phase B update above).
2. **Decide the default — DONE:** worker is the default with inline fallback when
   blob workers are blocked/unavailable; `createWebNocket({ transport: "inline" })`
   is the documented override. `supports` and the `Machine` API are unchanged.
3. **COOP/COEP (optional) — DOCUMENTED + TESTED:** headers and behavior are covered
   in `packages/web/README.md` and tested in all three engines; the demo stays
   without COOP/COEP (no third-party assets are embedded, so enabling it later is
   optional).
4. **OPFS (Phase C) — NEXT:** implement OPFS probing/inspection via
   `dataDiskInfo`, migrate-on-first-boot behind an explicit option (with progress
   - quota error mapping), extend `list/remove/export/import` to OPFS (export can
     use the worker's disk APIs or a worker-side export path), and keep IDB as the
     fallback for browsers/pages where OPFS is unavailable. Engine migration is
     one-way, so keep a backup/export path and clear error hints; worker-hosted
     kernels are now available to host `OpfsDisk`.

## Open questions answered in the Phase B spike

- **Bundle/worker under Firefox/WebKit/demo:** yes — the self-contained bundle
  works with no extra worker asset in Chrome, Firefox and WebKit, including the
  static demo (no CSP headers, same-origin wasm/Range assets).
- **`expose().fetch()`, mounts and snapshots through the worker:** yes — real guest
  HTTP fetch, `/work` and custom `MemoryFs` mounts and snapshot/restore all pass.
- **Worker network backends:** the core API passes `NetBackend`/policy closures,
  which are not serializable engine specs. Auto runs them inline; explicit worker
  rejects with `E_UNSUPPORTED`. A future serializable wisp spec could move them into
  the worker without changing this default.
- **CSP/`worker-src blob:`:** `worker-src blob:` + `'wasm-unsafe-eval'` is sufficient
  and tested; `worker-src 'none'` falls back inline; `file://`/insecure contexts lack
  blob-worker/WebAssembly support and already fail `checkSupport()` or use inline
  where workers are unavailable.
- **IDB-inline vs IDB-worker:** boot is comparable; the worker cuts page event-loop
  jitter under CPU load (table above). OPFS throughput and `apk add`/file-heavy
  comparisons remain open for Phase C.

## Remaining open questions for Phase C (OPFS)

- OPFS extent-file export/import integration with the existing `NOCKET-STORAGE-BACKUP 1`
  archive contract, including quota checks and corruption/rollback paths.
- Migration UX and lock fencing between legacy IndexedDB disks and new OPFS disks,
  including multi-tab races and one-way migration failure recovery.
- OPFS performance on real Alpine workloads (`apk add`, file-heavy writes, snapshots)
  and Safari/private-window behavior where OPFS may be unavailable.
- Whether the default should stay IndexedDB or switch to OPFS per engine after the
  above is measured.
