# Research: worker-hosted kernel and OPFS storage for `@nocket/web`

**Date:** 2026-12-19
**Status:** research / proposal (not implemented)
**Scope:** decide whether and how `@nocket/web` should move the unkernel kernel
into a dedicated Web Worker and use OPFS for persistent data disks, without
changing the universal `@nocket/core` `Machine` API.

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

## Current `@nocket/web` shape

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

1. **Spike B (worker + IDB):** add a runtime option to `createWebRuntime` (or
   a separate `createWorkerWebRuntime` internally) that passes `worker: true`
   and disk/network specs. Verify in Chrome/Firefox/WebKit: bundle loads
   (blob worker allowed), base + Alpine boot, `exec`/`spawn`/`fs`/mounts,
   `expose().fetch`, snapshots/restore, storage lock/commit/discard, archive
   export/import still work. Measure boot time and a CPU-bound command's effect
   on page responsiveness. Check CSP guidance (`worker-src blob:` and
   `script-src` implications) and document it.
2. **Decide the default:** if B is green on all engines and overhead is small
   (worker startup ~tens of ms), make worker mode the default when
   `Worker`/`URL.createObjectURL` are available, with inline fallback for
   contexts that block blob workers (CSP, sandboxed iframes) selected via a
   documented option. Keep `supports` and Machine API unchanged.
3. **OPFS (Phase C):** implement OPFS probing/inspection via `dataDiskInfo`,
   migrate-on-first-boot behind an explicit option (with progress + quota
   error mapping), extend `list/remove/export/import` to OPFS (export can use
   the worker's disk APIs or a worker-side export path), and keep IDB as the
   fallback for browsers/pages where OPFS is unavailable. Engine migration is
   one-way, so keep a backup/export path and clear error hints.
4. **COOP/COEP (optional):** document headers for users who want shared
   transport and multi-CPU (`cpus > 1`), add them to the demo only after
   checking third-party assets, and surface `cpuLimit` reasons when the page is
   not isolated.

## Open questions to answer in the spike

- Does the bundled blob worker work under Firefox/WebKit and under the demo's
  Vercel headers without extra worker assets?
- Does `Machine.expose().fetch()` and `MemoryFs` `/work` work through
  `WorkerKernel`'s host-side vsock, and does `snapshot()`/`restore()` preserve
  the current core behavior?
- Which network backends can be expressed as worker boot specs (wisp/custom
  `NetBackend`), and how should `@nocket/web` report an unsupported backend in
  worker mode?
- What is the measured latency/throughput difference between IDB-inline,
  IDB-worker and OPFS-worker on real Alpine workloads (boot, `apk add`,
  file-heavy writes, CPU-bound loop)?
- How do CSP and `worker-src blob:` behave in typical embedding apps, and how
  does `file://`/insecure context fall back?
