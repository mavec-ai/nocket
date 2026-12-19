# Nocket — Design

**Date:** 2026-12-18
**Status:** Approved (M1 and M2 implemented — 0.2.0)
**Repo:** `mavec-ai/nocket` · **npm:** `@nocket/node`, `@nocket/cli`, `@nocket/core`, `@nocket/web`, `@nocket/mcp`

## 1. Intent

Nocket is a **portable Linux machine in WebAssembly for many purposes**, delivered as
packages. One engine, one small API, every platform: CLI, Node SDK, browser SDK, and
later Android, iOS, React Native and Flutter.

It is inspired by the _form_ of pi (a minimal, extensible agent harness) — unified,
minimalist, extensible — not by its domain. Nocket is not an agent; an agent is one
extension/use case among many (a web playground, a portable dev box, a sandbox for
plugins, education, CI).

**One-line vision:** _A portable Linux VM, anywhere. Small core, strong defaults,
everything else an extension._

## 2. Goals

- `Machine.boot()` works with zero configuration on every supported platform.
- One API shape and one semantic model everywhere: TS/JS (Node + browser), and,
  in later milestones, Swift and Kotlin with the same method names and result shapes.
- A portable Linux userland with a real package manager (`apk`) and unmodified
  aarch64 binaries: `python3`, `node`, `npm`, `ffmpeg`.
- **Two honest base templates** — `@nocket/base` (alias `base`) and `@nocket/alpine`
  (alias `alpine`). Packages are installed inside the machine; there are no hidden
  package recipes.
- Persistent storage that is safe by default: a named disk belongs to one template
  base, carries metadata, and is locked while a machine has it open.
- Clean, typed errors with stable codes and actionable hints.
- Clean licensing boundary: our packages MIT, engine GPL-2.0-or-later with source offer.

## 3. Non-goals (v0.1 / M1)

- Desktop UI, GL/Vulkan/VA-API, USB, Bluetooth, serial, Tailscale, camera, sound.
- Agent harness / LLM loops (agent adapters are examples/extensions).
- Old engines without JSPI (iOS < 27, Chromium < 137, Firefox < 153, Safari < 27,
  Node < 24.20).
- IPv6, inbound connections, Windows-specific testing.
- Built-in package recipes (`python-node`, `ffmpeg`, …), template snapshot caches and
  package markers — removed in 0.2.0.
- Host sockets in the browser and native mobile shells (M2/M3: Android library,
  iOS Swift Package, RN, Flutter).

## 4. Anti-goals

- A fat core or platform-specific API drift.
- Hidden magic: silent downloads, silently discarded data, silently ignored options,
  magically preinstalled package sets.
- Empty or thin packages that only re-export (`types`, `utils`, `config`, …).
- Coupling to one agent framework or one LLM provider.

## 5. Constraints

- **Engine:** `unkernel` (npm, pinned `0.3.0-261211-8c60aa6`) — Linux 7.3 compiled to
  wasm (`arch/wasm`, real MMU) + kwemu aarch64 emulator/JIT. License
  `MIT AND GPL-2.0-only`. Requires JSPI.
- **Runtime:** Node >= 24.20 (JSPI), browsers with JSPI. Bun 1.4+ may work as a runtime
  (JSPI shipped), but Node is the tested target; Bun is the package manager/tooling.
- **Engine facts that shape the design** (verified on `unkernel@0.3.0-261211-8c60aa6`,
  Node 24.24.0, macOS 26.3 arm64):
  - Base shell boots in ~50 ms; Alpine boots in ~50 ms; restore from snapshot ~35–190 ms.
  - Snapshots cannot include disks that keep writes in memory only (`snapshot: true`).
  - A snapshot records devices, CPU count and mounts: restoring requires the same
    devices (display/sound/net/… present or not, network MAC), same CPU count, same
    mount paths. `memoryMiB` is ignored on restore.
  - Snapshot restore with a persistent data disk requires the disk to be unchanged
    since the snapshot (write generation). If the disk was written after the snapshot,
    restore fails with the disk named. `forkDisks` is not in the 0.3.0 package.
  - Guest network is a user-mode stack with a pluggable `NetBackend` (`connect`,
    `lookup`, optional `udp`, `ping`). `directBackend()` gives real host sockets.
  - `policyBackend(inner, policy)` wraps a backend with an allow/deny policy, sniffing
    TLS SNI / HTTP Host on the sniff ports. `fetchRoutes` exists for browser routes.
  - Programs run through the guest's kwtty over vsock: `kernel.exec()` resolves with
    `{ stdout, stderr, exitCode, signal }` (non-zero exit resolves); `kernel.spawn()`
    returns a streaming subprocess on pipes or a pty; `kernel.connect(port)` opens a
    raw TCP stream to a guest loopback server; `kernel.fetch()` speaks HTTP to it.
  - On distro images the default user is `user` (1000) with passwordless `sudo`;
    `apk` starts with the `main` repository only. `python3` and `nodejs` are in
    `main`; `npm` and `ffmpeg` are in `community`. `/etc/kw-apk-enable` (run as the
    default user; it re-execs `sudo -n` when needed) appends the lazy `community`
    repository listed in `/etc/kw-apk-lazy`. Root commands can pass `user: "root"`.
  - A persistent data disk is an ext4 image (`kwdata`) created sparse (4 GiB) from the
    datadisk template bundled in the kernel module (`bundledBoot(module).datadisk`,
    `createImageFromKwsparse(path, datadisk)`). With a distro, the root overlay lives on
    that disk under `/data/distros/<name>/`, so installed packages persist.
  - `fetchDistro("alpine", { cacheDir })` downloads and verifies the ~2.5 MB Alpine
    image into `<cacheDir>/<tag>/alpine.erofs` with an `alpine.erofs.verified` sidecar
    and `<cacheDir>/<tag>/distros.json`; the Node runtime passes
    `<cache>/distros` as `cacheDir`.

## 6. Principles

1. **Unified** — one core, one API, one semantics. Platform differences live behind
   runtime adapters, never in the public API.
2. **Minimalist** — one noun (`Machine`), a small set of verbs, headless by default.
   Every option is optional; defaults are good. No recipes, no magic package sets.
3. **Extensible** — adapters (`NetBackend`, `Fs`), distro image templates, examples and
   future platform shells plug in without changing the core.
4. **Clean** — typed errors (`MachineError` with stable codes + hints), frozen public
   export surface, no hidden side effects, no thin packages.
5. **Beautiful, boring UX** — one line to boot, one line to run, readable progress,
   concise help with examples, consistent output.

## 7. Architecture

```
shells:   @nocket/cli (CLI) · @nocket/node (Node SDK) · @nocket/web (browser)   [M2+: Android · iOS · RN · Flutter]
                     └──────────────────────────┬──────────────────────────┘
@nocket/core (TS, MIT) — universal, platform-neutral
  Machine: boot · exec · spawn · shell · fs · snapshot · restore · reset · expose · stop
  Runtime adapter interface · official templates · storage contract · network policy · error model
                     └──────────────────┬──────────────────┘
host runtime: unkernel JS SDK (MIT, pinned 0.3.0-261211-8c60aa6)
  createKernel · NetStack/NetBackend · disks · mounts (9p) · snapshots · kwtty · fetchDistro
                     └──────────────────┬──────────────────┘
engine: unkernel.wasm (GPL-2.0) — Linux 7.3 wasm + kwemu/JIT + drivers + initramfs
```

Only downward dependencies. `@nocket/core` imports only universal exports and types from
`unkernel` plus one platform-specific piece: nothing. Platform packages construct a
`Runtime` and call `createNocket(runtime)` which returns a `Machine` class bound to it.

### 7.1 Packages (dense, not scattered)

| Package         | npm name                 | Responsibility                                                                                                                                                               |
| --------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core` | `@nocket/core`           | Universal `Machine` implementation, error model, official templates, storage & runtime contracts, policy, fs API. Runtime dependency: `unkernel` only.                       |
| `packages/node` | `@nocket/node`           | Node runtime adapter (storage disks/locks, distro cache, host endpoints) + Node SDK entry (`Machine`). Runtime factory and template helpers live at `@nocket/node/runtime`.  |
| `packages/cli`  | `@nocket/cli`            | `nocket` binary (`shell`, `run`, `template`): args, UI, terminal handling. Depends on `@nocket/node`; no runtime/storage/socket logic of its own.                            |
| `packages/web`  | `@nocket/web`            | Browser runtime adapter, browser entry (IndexedDB storage + Web Locks, storage archive helpers), self-contained browser bundle + `unkernel.wasm` + `alpine.erofs`.           |
| `packages/mcp`  | `@nocket/mcp`            | Stdio MCP server (`nocket-mcp`): safe-by-default lazy Linux sandbox for AI agents. Depends on `@nocket/node` and the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`). |
| `apps/demo`     | `@nocket/demo` (private) | Static Vercel demo of persistent `@nocket/alpine` (built into `apps/demo/dist`), a Range-capable preview server and browser tests.                                           |

Deliberately **not** created: `types`, `utils`, `config`, `templates`, `headless`,
or per-adapter packages. The CLI is a thin package over the Node SDK because the
unscoped name `nocket` is unavailable on npm (too similar to `nock`); keeping the
SDK as `@nocket/node` and the binary as `@nocket/cli` gives each one a clear job
and name. Future shells (`android`, `ios`, `react-native`, `flutter`, `desktop`)
arrive in M2–M4 as real, tested packages only.

### 7.2 Public API

```ts
import { Machine } from "@nocket/node"; // Node ("@nocket/web" in browsers)

const vm = await Machine.boot(); // @nocket/base shell, ephemeral, default net
const alpine = await Machine.boot({ template: "@nocket/alpine" }); // alias "alpine" works too
await alpine.exec("/etc/kw-apk-enable && sudo apk add --no-cache python3 nodejs npm");

const r = await alpine.exec("python3 -c 'print(6 * 7)'"); // string → sh -lc, cwd /work
const r2 = await alpine.exec("python3", ["-c", "print(1)"]); // file + args, no shell
// r: { stdout: string; stderr: string; exitCode: number | null; signal: number | null }

const p = await vm.spawn("npm", ["start"]); // pipes; stdout/stderr ReadableStream
const t = await vm.shell({ cols: 80, rows: 24 }); // pty login shell (Terminal)
await vm.fs.write("/work/notes.txt", "hello"); // /work is the shared folder
const snap = await vm.snapshot(); // stops the machine at a consistent point
await vm.restore(snap); // resumes it
const ep = await vm.expose(3000); // Endpoint: url? + fetch() + close()
await vm.reset(); // fresh boot with the original options
await vm.stop(); // graceful poweroff, fallback to stop
```

**`Machine.boot(options?: BootOptions)`**

| Option       | Type                                                                                       | Default              | Notes                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `template`   | `"@nocket/base" \| "@nocket/alpine" \| "base" \| "alpine" \| { url, sha256? } \| { path }` | `"@nocket/base"`     | Official templates or a distro image reference (7.3). Omit it with named `storage` to resume the stored template. |
| `memoryMiB`  | integer 64–65536                                                                           | `512`                | Freely chosen for every template.                                                                                 |
| `cpus`       | integer 1–16                                                                               | `1`                  |                                                                                                                   |
| `storage`    | `"ephemeral" \| "persist" \| { name }`                                                     | `"ephemeral"`        | `persist` names the disk after the template base (`base`, `alpine`, `custom`). See 7.4.                           |
| `net`        | `"auto" \| "off" \| NetBackend`                                                            | `"auto"`             | Node auto = host sockets (`directBackend()`); web auto = off.                                                     |
| `policy`     | `{ allow?: string[]; deny?: string[] } \| NetPolicy`                                       | —                    | Applied to the network backend (7.6).                                                                             |
| `mounts`     | `Record<string, FsSource>`                                                                 | `/work` = `MemoryFs` | `/work` always exists; host folders are mounted explicitly.                                                       |
| `onProgress` | `(event: ProgressEvent) => void`                                                           | —                    | `{ stage, detail? }`.                                                                                             |
| `signal`     | `AbortSignal`                                                                              | —                    | Cancels boot and distro downloads.                                                                                |

`ProgressEvent.stage`: `"support" | "template" | "download" | "boot" | "ready"`.
`ExecOptions.maxOutputBytes` caps stdout and stderr (each) — exceeding it kills the
program and rejects `E_IO`; the engine default is 64 MiB per stream. `Machine.info`
also reports `mounts` (sorted guest paths) and `supports` (`{ storage, hostEndpoints }`
from the runtime).
Unknown boot options and unknown `storage`/template-reference fields are rejected with
`E_OPTION` — nothing is silently ignored. `info.template` is the canonical label
(`"@nocket/base"`, `"@nocket/alpine"` or `"custom"`).

**`Machine` members:** `exec`, `spawn`, `shell`, `fs` (`read`, `readText`, `write`,
`list`), `syncMounts`, `snapshot`, `restore`, `reset`, `expose`, `stop`, `info`
(read-only), `state` (`"running" | "stopped"`).

**Runtime contract (`@nocket/core`):**

- `Runtime`: `name`, `version`, `engineVersion`, `supports: { storage, hostEndpoints }`,
  `checkSupport()`, `createKernel()`, `resolveDistro()`, `defaultNet?()`,
  `createEndpoint?()`, `cacheDir?()`, `storage?` — and, on the Node runtime,
  `templateInstalled()`, `installTemplate()`, `removeTemplate()`.
- `RuntimeStorage`: `inspect(name)` → `{ name, base, template } | undefined` (never
  locks) and `open(name, { base, template }, context?)` → `RuntimeStorageLease { disks, info, release() }`.
  `context` is optional `{ customNet: boolean }` describing the boot's network mode so
  a runtime can reject/migrate storage before a kernel starts (web uses it to avoid
  migrating/creating OPFS storage on inline custom-net boots).
- There is no template snapshot store and no recipe/marker machinery in the contract.

### 7.3 Templates

Nocket ships **exactly two official templates** (single source of truth in
`packages/core/src/templates.ts`):

| Name             | Alias    | Base   | What it is                                                                                                                                                                                   |
| ---------------- | -------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@nocket/base`   | `base`   | base   | Base shell: busybox and unkernel's guest tools, no distro image. Instant and offline.                                                                                                        |
| `@nocket/alpine` | `alpine` | alpine | Alpine Linux 3.24 from the engine's distro image, with `apk`. On Node the image is downloaded/verified once (~4 MB); in the browser it is shipped next to the bundle as `dist/alpine.erofs`. |

- Aliases are canonicalized at validation: `validateTemplateRef("alpine")` →
  `"@nocket/alpine"`. Unknown names fail with `E_TEMPLATE` listing the official names.
- `python-node` and `ffmpeg` are **not** templates. They fail with `E_TEMPLATE` and a
  hint to boot `@nocket/alpine`, run `/etc/kw-apk-enable` (adds Alpine's community
  repository, needed for `npm` and `ffmpeg`) and install packages with `sudo apk add …`.
- There are no recipes, no package markers, no template snapshot cache and no
  `nocket template build` command. Installed packages simply live in the machine (RAM
  overlay for ephemeral runs, persistent storage disk otherwise).
- `@nocket/alpine` boot: open/lock storage first (fail fast on mismatch/in-use), then
  resolve the image through `runtime.resolveDistro("alpine", onProgress, signal)`
  (`fetchDistro` in the Node runtime, cached under `<cache>/distros/<tag>/alpine.erofs`
  with `.verified` and `<tag>/distros.json`). Progress `download` details:
  total/percent, then `"cached"` or `"downloaded"`.
- Browser (`@nocket/web`): the unmodified engine release image is pinned at
  `distros/alpine-<engineVersion>.erofs` (SHA-256 recorded in the web runtime) and copied
  to `dist/alpine.erofs` at build time. `resolveDistro("alpine")` returns
  `{ kind: "http", url: new URL("./alpine.erofs", import.meta.url).href, sha256 }`; the
  engine reads it with HTTP Range requests from the same origin, so the static host must
  answer `Range` with `206` and `Content-Range` (cross-origin images additionally need
  CORS exposing `Content-Range`). No download progress events are emitted for the lazy
  image. Guest networking is off by default on web, so `apk add` needs a `NetBackend`.
- Distro image references: `{ url, sha256? }` — HTTPS only, optional SHA-256, works in
  the browser — or `{ path }` — Node only, validated by the Node runtime. Both are
  cold boots with no packages and `info.template === "custom"`; their storage base is
  `custom`.
- Node template helpers (exported from `@nocket/node/runtime` and used by
  `@nocket/cli`; canonical names and aliases accepted):
  - `templateInstalled(name)`: `@nocket/base` → always `true`; `@nocket/alpine` → true iff
    a cached `alpine.erofs` exists under `<cache>/distros/*/`.
  - `installTemplate(name)`: `@nocket/base` no-op; `@nocket/alpine` → `fetchDistro` (downloads
    and verifies if missing, uses the cache otherwise, no VM boot).
  - `removeTemplate(name)`: `@nocket/base` → `E_OPTION` ("built in and cannot be
    removed"); `@nocket/alpine` → removes cached `alpine.erofs`, `alpine.erofs.*`
    sidecars/partials; returns whether anything was removed. Other cached distros and
    `distros.json` are kept.

### 7.4 Storage

Persistent storage is a named, sparse 4 GiB ext4 data disk created from the engine
bundle (`datadisk` template via `createImageFromKwsparse`). Layout in the Node runtime:

```
<cache>/storage/<name>.img    data disk
<cache>/storage/<name>.json   metadata: { version: 1, name, base, template, createdAt }
<cache>/storage/<name>.lock   lock: { pid, token, createdAt } (atomic link, mode 0o600)
```

- Storage names: `^[a-z0-9][a-z0-9._-]{0,63}$/i`; invalid → `E_OPTION`.
- `storage: "persist"` → storage name equal to the template base (`base`, `alpine`,
  `custom`). `storage: { name }` → that name. `storage: "ephemeral"` → no disk.
- **Resume semantics (core, in `prepareRuntimeState`):**
  1. `template` absent + `storage` ephemeral/persist → `@nocket/base`.
  2. `template` absent + `storage: { name }` → `runtime.storage.inspect(name)`; existing
     official metadata resumes its template (`@nocket/base` or `@nocket/alpine`); existing
     `custom` metadata → `E_STORAGE` with a hint to pass the same image again; missing
     storage → `@nocket/base`.
  3. `template` present → validated/canonicalized; `storage: { name }` opens with that
     base/template.
- **Metadata validation:** missing image with metadata, image without metadata (orphan),
  unreadable/corrupt JSON, invalid schema (unknown base, template not matching base,
  wrong name, missing or unparseable createdAt) → `E_STORAGE`; never ignored or
  silently recreated. A failed image creation removes the partial `.img`; a failed
  metadata write removes the new image.
- **Locking:** `open()` creates the lock atomically with its complete JSON content: a
  unique temp file is hard-linked into place (`link()` fails with `EEXIST` if the lock
  exists), so readers never see an empty/half-written lock; filesystems without hard
  links fall back to `open("wx")` + write and verify the path still holds their content
  before succeeding, and readers give empty/unparseable lock files a short grace period
  before treating them as stale. An existing lock whose PID is
  alive (including the same process) → `E_STORAGE` "in use by process N" with a hint.
  A lock whose PID is dead or whose file is corrupt is stale and reclaimed under a
  short-lived claim file (`.<name>.lock.claim`, created the same atomic way): the
  reclaimer re-checks that it still holds the claim, atomically renames the stale lock
  to a unique tomb, verifies the captured file still has the stale content it
  inspected (restoring it via hard link — or an exclusive recreate on filesystems
  without hard links — instead of deleting if a fresh lock replaced it), and only then
  creates its own lock. A claim left by a dead process is reclaimed the same verified
  way; a fresh claim captured by mistake is restored, never deleted.
  If reclaim does not finish in 5 s the caller gets `E_STORAGE` "busy". `release()`
  removes the lock only if its token matches and is idempotent; `inspect()` never locks.
- **`inspect()` validation:** like `open()`, it rejects corrupt/invalid metadata,
  metadata whose disk image is missing, and an orphan disk image without metadata
  (`E_STORAGE`) — it only skips locking/creation.
- **Mismatch:** opening an existing storage with a different base/template →
  `E_STORAGE` `storage "<name>" belongs to <label>, not <requested>` with a hint to
  boot the stored template or use another name. Checked before any template download.
- **Lease lifecycle (core):** the lease is acquired in `prepareRuntimeState` and held
  while the kernel runs. Released on `stop()`, successful `snapshot()`, natural guest
  exit, failed boot, and before `reset()`/`restore()` reopen it; `restore()` reacquires
  the lease and revalidates disks (may fail with `E_STORAGE`). `reset()` re-runs the
  full boot preparation, including storage resume.
- Base shell: the data disk is mounted at `/data` (writable by root; default user via
  `sudo`). Alpine: the data disk also carries the root overlay under
  `/data/distros/alpine/`, so installed packages persist.
- **Browser (`@nocket/web`):** `supports.storage === true`. Storages use an engine data
  disk in **IndexedDB** (default) or **OPFS** (opt-in via
  `createWebNocket({ storageBackend: "opfs" })` for new storages/imports):
  `{ kind: "data", template: "bundled", name: "nocket.<name>", version, backend }`.
  New storages/imports use a unique generation (`v1@<16 hex>`) so staged replacement is
  atomic; legacy/migrated disks keep `v1`. Metadata in `localStorage` under
  `nocket:storage:<name>` is record version 2 (`version, name, base, template,
  createdAt, backend, diskName, diskVersion`); version 1 records are still read as
  IndexedDB `kwdisk:nocket.<name>-v1`. A Web Lock plus an in-tab held set is the
  exclusive lock (released on `stop()`/tab close). `inspect()`/`open()` probe the
  recorded backend disk read-only and apply the same
  missing/orphan/corrupt/mismatch/in-use `E_STORAGE` rules; orphan discovery covers
  IndexedDB databases (legacy/generation) and OPFS directories under `kwdisk/`. New
  storage metadata is committed only after the kernel booted and the disk verified;
  failed first boots delete the partial IndexedDB database/OPFS directory and leave no
  metadata. Engine fallback-to-memory log lines (including forwarded worker logs) turn
  into `E_STORAGE` instead of silently degrading. OPFS requires a secure context,
  browser OPFS, the Web Worker transport and no custom net/policy; otherwise explicit
  OPFS usage fails early with `E_UNSUPPORTED` and an IndexedDB hint (never silent
  fallback). Legacy IDB→OPFS migration is one-way, preserves disk id/uid/gen so
  snapshots resume, checks `navigator.storage.estimate()` quota, and switches metadata
  atomically (old storage untouched on failure). Storage is scoped to the browser
  origin; no files or lock files exist. The kernel runs in a dedicated Web Worker by
  default (`transport: "auto"`; inline fallback when blob workers are
  blocked/unavailable) and attaches the IndexedDB/OPFS disk from the worker; storage
  probing/locks/metadata/archives/OPFS page-thread codec/migration stay on the page
  thread.

#### Storage management and backup

- Core defines the shared archive contract (`storage-archive.ts`,
  `storage-management.ts`): `NOCKET-STORAGE-BACKUP 1` = magic line + canonical JSON
  header (`format: "nocket-storage"`, `version: 1`, name/base/template/createdAt/
  engine, disk `{ format: "kwsparse+gzip", size, blockSize: 4096, blocks, sha256 }`)
  - gzipped engine kwsparse body containing only non-zero 4 KiB blocks. Header
    validation rejects malformed/unknown fields, invalid metadata, bad sizes/block
    counts and non-hex digests with `E_STORAGE`.
- Node runtime (`@nocket/node/runtime`): `listStorages()` reports `ready`, `in-use`
  (with pid), `corrupt`, `missing-disk` and `orphan`; `removeStorage(name)` deletes
  metadata, image and the `.img.kwsnap` snapshot sidecar under the exclusive lock
  (refused while in use); `exportStorage(name, file)` scans non-zero blocks in two
  streaming passes, gzips the kwsparse image, hashes the compressed body, writes
  temps and renames atomically (refused while in use and over its own storage
  files); `importStorage(file, { name?, force? })` validates header + SHA-256 +
  kwsparse structure into a temp sparse image, installs atomically, refuses existing
  storage unless `force`, and restores old files if a forced swap fails. The CLI
  exposes `nocket storage list|remove|export|import` with `--json`, `--name`,
  `--force`.
- Browser (`@nocket/web`): exports `listStorages()` (statuses + `backend`),
  `removeStorage(name)` (all IDB/OPFS artifacts + metadata; labels `kwdisk:<id>` /
  `kwdisk/<id>`), `exportStorage(name)` (from IDB or OPFS via page-thread extent
  reader/Web Crypto/CompressionStream), `importStorage(archive, { name?, force?,
  backend? })` (validates whole archive, stages a new disk generation in the target
  backend, swaps metadata last, cleans old artifacts, removes staging on failure),
  and `migrateStorage(name, { onProgress? })` plus boot option
  `createWebNocket({ migrateToOpfs: true, onStorageMigrationProgress })`. Archives use
  the shared `NOCKET-STORAGE-BACKUP 1` format and are cross-runtime Node↔browser
  (including OPFS) compatible. Browser list includes orphan IDB/OPFS artifacts and
  in-use status from Web Locks (`navigator.locks.query()` + same-tab held set). The
  page-thread OPFS codec (`opfs.ts`) reads/writes engine-compatible `KWOPFSH1` header
  slots plus extent files and validates layout strictly.

### 7.5 Snapshots, restore, reset, stop

- `snapshot()` requires a running machine; it snapshots with `stop: true` (the machine
  stops at a consistent point), encodes with `encodeSnapshot`, releases the storage
  lease, and returns `Snapshot { bytes, fingerprint, memoryMiB, cpus }`. Disks that
  keep writes in memory only are refused by the engine → `E_SNAPSHOT` with hint.
  `restore()` resumes from the same boot configuration (distro, mounts, disks, devices)
  and wraps engine failures (missing mount, device mismatch, CPU mismatch, disk changed)
  as `E_SNAPSHOT` with the engine's reason as message.
- `restore(snapshot | Uint8Array)` works on a stopped machine (and stops a running one
  first). `Snapshot.bytes` alone is sufficient input. Storage disks are reopened and
  their lease reacquired; an in-use storage rejects with `E_STORAGE`.
- Persistent data disks make older snapshots invalid once written after the snapshot
  (engine rule); the error is surfaced verbatim, never silently retried.
- `reset()` stops the machine and boots again from its original options (including a
  storage resumed without a template). In-memory and root-overlay changes are gone;
  persistent storage is kept (it is a disk, not RAM).
- `stop()` attempts a graceful poweroff and falls back to `kernel.stop()` after 2 s.
  Idempotent; releases the storage lease.
- Lifecycle operations (`stop`, `reset`, `restore`, `snapshot`, `expose`) are
  serialized per machine: concurrent calls run one after another, never racing
  kernels, disks, leases or endpoints.

### 7.5.1 Mount synchronization

Host mounts are served over 9p with fixed guest mount options
(`cache=readahead,metatimeout=1000`): host changes normally become visible within
about a second, and there is no engine mount option to shorten that window.
`syncMounts()` gives callers a deterministic point: it runs
`echo 3 > /proc/sys/vm/drop_caches || sudo -n sh -c 'echo 3 > /proc/sys/vm/drop_caches'`
as the guest's default user (root on the base shell; passwordless sudo on Alpine),
dropping page/dentry/inode caches so new file opens see current host contents.
Open descriptors and running programs are unaffected. A failed guest command maps
to `E_UNSUPPORTED` with a hint; a stopped machine maps to `E_OPTION`.

### 7.6 Network & policy

- `net: "auto"` → Node: `directBackend()` (real sockets, real DNS, UDP, half-close);
  web: off. `net: "off"` → no network device. `net: <NetBackend>` uses a user backend.
  A user backend is wrapped per kernel in a managed facade: the engine closing the
  kernel's network tears down the connections opened through that facade without
  closing the user's backend, so `restore()` and `reset()` keep working with the same
  backend. Default backends are created fresh per kernel.
- `policy`: an object `{ allow?: string[], deny?: string[] }` compiles to a `NetPolicy`.
  Matching uses the sniffed name (TLS SNI / HTTP `Host`), the last DNS name resolved
  for the destination, and the destination IP. Rules are exact hostnames/IPs or
  `*.suffix` wildcards; deny wins; unknown fields are rejected (`E_OPTION`).
  - When `allow` is present everything unmatched is refused (fail closed). If the
    match is on the **sniffed name**, the verdict returns `{ host: name }`, so the
    inner backend connects to the authorized name rather than the guest-chosen IP —
    forging an allowed SNI/Host cannot redirect a connection to an arbitrary IP.
    Matches on the last resolved DNS name or on an explicit IP are already bound to
    the destination the backend resolved or was given.
  - A `deny`-only rule filters names visible in DNS, SNI and `Host`; it is not a
    complete egress boundary (the guest can still reach an unlisted IP directly).
    Use `allow` for an enforceable allow list.
  - A function `(info) => boolean | { host?, port? }` is passed through unchanged as
    the engine's `NetPolicy`.
- Policies wrap the backend with `policyBackend(backend, policy)`. Without `policy`,
  the backend is used as-is.

### 7.7 Filesystem (`machine.fs`)

`fs` exposes the **host mounts** (`/work` and any `mounts`), not the guest root FS.
Paths are guest-absolute and normalized; anything outside a mount is `E_PATH`.
Operations: `read(path): Promise<Uint8Array>`, `readText(path): Promise<string>`,
`write(path, data: string | Uint8Array): Promise<void>`, `list(path): Promise<FsEntry[]>`
(`{ name, type: "file" | "dir" | "symlink" }`, without `.`/`..`). Implemented over the
generic `Fs` interface (`getattr`, `readdir`, `open`, `create`/`open` write,
`FsFile.read/write`). Plain object trees in `mounts` are wrapped in `MemoryFs`.
Guest writes reach hosts immediately; host writes reach the guest within ~1 s (9p
attribute cache, engine behavior — documented, tested with a wait).

### 7.8 Expose

`expose(port)` returns an `Endpoint { port, url?, fetch(path?, init?), close() }`.

- Node runtime opens a real loopback TCP server on an ephemeral port that proxies each
  connection to the guest's `127.0.0.1:port` through the engine's kwtty CONNECT;
  `url` is `http://127.0.0.1:<hostPort>`; `fetch` goes through that URL. Connections
  apply backpressure and are tracked/closed with the endpoint.
- Web runtime has no host sockets: `url` is `undefined`, `fetch` calls the engine's
  HTTP-over-vsock `kernel.fetch("http://guest:<port><path>")`.
- Endpoints are closed on `stop()`, `reset()`, `restore()`.

### 7.9 Errors

`MachineError extends Error` with `code`, human `message`, optional `hint`, `cause`.

| Code            | Meaning                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `E_UNSUPPORTED` | Engine/device/platform lacks a capability (JSPI missing, option unsupported on platform)         |
| `E_OPTION`      | Invalid option or invalid use in the current state (machine stopped, bad path, bad number)       |
| `E_TEMPLATE`    | Unknown template, packages that are not templates, distro image unavailable/download failure     |
| `E_BOOT`        | Kernel boot failure not covered by a more specific code                                          |
| `E_TIMEOUT`     | Command timeout                                                                                  |
| `E_ABORTED`     | Aborted through `signal`                                                                         |
| `E_NOT_FOUND`   | Program or file not found                                                                        |
| `E_IO`          | Filesystem/IO failure                                                                            |
| `E_NETWORK`     | Guest/server connection failure (`expose` proxy, refused, reset)                                 |
| `E_SNAPSHOT`    | Snapshot/restore rejected (disk changed, device/mount mismatch, bad bytes)                       |
| `E_STORAGE`     | Named storage failure: in use, base/template mismatch, missing image, orphan image, bad metadata |
| `E_PATH`        | Path outside host mounts or invalid                                                              |
| `E_INTERNAL`    | Unexpected error (always carries `cause`)                                                        |

Guest non-zero exits are **not** errors; they resolve with `exitCode`.

### 7.10 CLI

The CLI ships as `@nocket/cli` (binary `nocket`, depending on `@nocket/node`):
`npm install -g @nocket/cli` or `npx @nocket/cli …`.

```
nocket                              # interactive login shell (default template @nocket/base)
nocket run "<command>"              # one command, streams stdout/stderr, propagates exit code
nocket run --json "<command>"       # prints {"stdout","stderr","exitCode","signal"}
nocket template list                # official templates + status: built-in / installed / not installed
nocket template install <name>      # download the alpine image (base: "built in — nothing to install")
nocket template remove <name>       # remove downloaded template artifacts (base: error)
nocket storage list [--json]        # named storages + status
nocket storage remove <name>        # delete a storage (refused while in use)
nocket storage export <name> [file] # compact .nocket archive (default <name>.nocket)
nocket storage import <file> [--name <name>] [--force]  # import archive
nocket --help | --version
```

Flags: `-t, --template <name>`, `--memory <MiB>`, `--cpus <n>`, `--storage <name>`
(persistent named storage for this invocation), `--workdir <dir>` (mounted at `/work`,
default: current directory for `nocket` / `nocket run`, symlinks resolved), `--ephemeral`
(force ephemeral storage), `--no-net`, `--allow <host>` / `--deny <host>` (repeatable
policy rules; combining with `--no-net` is a usage error), `--port <guestPort>` (repeatable; interactive
shell only), `--json` (`run` and `storage` commands), `--name <name>` and `--force`
(`storage import` only), `-q, --quiet`, `--version`, `--help`. Template commands
accept only `-q, --quiet`; storage commands are documented in 7.4. Unknown
flags/arguments → `E_OPTION`-style usage error exit 2 with hint.

- Default storage for the CLI is **ephemeral** (like `npx unkernel`); a one-line banner
  says so and hints `--storage <name>` for persistence.
- `--storage <name>` without `--template` resumes the stored template (core storage
  resume semantics); `--template` without `--storage` is ephemeral. `--storage` and
  `--ephemeral` conflict. Template flags are validated before boot; a storage
  mismatch/in-use error is reported before any download. Because `--template` only
  accepts official names/aliases, a storage created from a custom `{ url }`/`{ path }`
  image cannot be resumed on the CLI: it fails with `E_STORAGE` and a hint pointing to
  the Node SDK (pass the same template) or another storage name.
- `nocket run` streams stdout/stderr through `spawn()` as data arrives (no output
  buffer limit, real ordering); `--json` runs through `exec()` and prints the one
  JSON line. `SIGINT`/`SIGHUP`/`SIGTERM` stop the machine and exit `128 + signal`.
- `nocket` interactive: raw stdin forwarded to the guest pty, output written to stdout,
  `Ctrl-]` quits gracefully (exit 0), external `SIGINT`/`SIGHUP`/`SIGTERM` quit with
  `128 + signal`; the terminal (raw mode) is always restored, and resize is forwarded.
- Exit codes: `nocket run` propagates the guest exit code (signal-ended → `128 + signal`);
  CLI/option/boot/template/storage failures exit `1`, usage errors `2`, aborted
  (`--signal`) `130`, timeout `124`.
- Colors/ANSI only when `stderr`/`stdout` is a TTY (`NO_COLOR` respected); `--quiet`
  suppresses the banner/progress; progress is a single rewritten stderr line.
- Help is short, with examples at the bottom (two templates + apk workflow).

### 7.11 Web

`@nocket/web` exports `Machine`, `createWebNocket({ transport })`, `MachineError`,
`isMachineError`, `OFFICIAL_TEMPLATES`, `officialTemplate`, storage management helpers
and types, and re-exports `MemoryFs`, `wispBackend`, `fetchRoutes` for convenience.
Browser support: JSPI required (Chrome/Edge 137+, Firefox 153+, Safari 27+).
`Machine.boot()` boots in a dedicated Web Worker by default (`transport: "auto"`:
one cached blob module worker probe; inline fallback when `Worker`/blob URLs are
blocked by CSP or unavailable, with worker-only startup failures retried inline) and
`vm.info.transport` reports `"messages"` (normal worker), `"shared"` (cross-origin
isolated worker with COOP `same-origin` + COEP `require-corp`, where `cpus > 1`
works) or `"inline"`. Explicit `transport: "worker"` rejects with `E_UNSUPPORTED`
and an actionable CSP/inline hint when workers cannot start; explicit `"inline"`
always runs on the page thread. Custom `NetBackend`/policy closures cannot cross into
a worker: auto uses inline for them, explicit worker rejects with `E_UNSUPPORTED`.
Storage is IndexedDB by default or opt-in OPFS (`storageBackend: "opfs"`, worker
transport + secure context + no custom net; atomic imports + one-way snapshot-safe
`migrateStorage()`/`migrateToOpfs` with progress/quota checks; legacy v1 metadata
still supported; default remains IDB for compatibility/private contexts/network
backends).
`@nocket/alpine` boots the bundled same-origin image (`dist/alpine.erofs`, Range
requests required); `template: { url }` cold-boots a hosted distro image, and image
load failures map to `E_TEMPLATE` with a Range/CORS hint (`BootError` stage/`distro:`
failures are recognized; other boot errors keep their normal mapping). Persistent
storage (IndexedDB + Web Locks), snapshots, `/work` and custom `MemoryFs` mounts,
`syncMounts`, `exec` (`maxOutputBytes`, timeout/abort), `spawn`, `shell`,
`expose().fetch`, policy and custom net backends work; browser `net: "auto"` is off
(pass a `NetBackend` for guest network). Host image `{ path }` is rejected by the web
runtime with `E_UNSUPPORTED`. The build emits `dist/index.mjs` (with chunks,
`unkernel` inlined) plus `dist/unkernel.wasm` and `dist/alpine.erofs` next to it;
browser usage is one module import from `dist/`. Browser tests cover worker and
inline transports, CSP `worker-src blob:` / `worker-src 'none'` fallback+error,
OPFS boot/list/remove/export/import/migration/atomic rollback/legacy v1, persistent
WebKit OPFS contexts plus ephemeral private-like IDB fallback, cross-runtime Node↔OPFS
archives and IDB/OPFS performance comparisons in Chrome/Firefox/WebKit,
COOP/COEP shared transport and 2 CPUs, custom mounts/expose fetch, storage/archive
round-trips and a responsiveness comparison in Chrome/Firefox/WebKit.

`apps/demo` is a private static app (plain ESM, no framework or bundler) built by
copying the demo sources plus `packages/web/dist` into `apps/demo/dist/nocket/`; it
boots `@nocket/alpine` with `storage: "demo"` in a Web Worker, shows the transport
and actual storage backend, saves and syncs a note, reloads, resumes without a
template, and shows the typed `E_STORAGE`/`E_TEMPLATE` states. Its storage panel
lists named storages, exports/imports `.nocket` archives (IndexedDB or OPFS target),
removes storages after confirmation, and migrates `demo` one way to OPFS with
progress; private-like contexts such as ephemeral WebKit degrade to the typed
`E_UNSUPPORTED` hint while keeping IndexedDB intact.
The `Demo Pages` workflow builds it with `bun run build:demo` and deploys
`apps/demo/dist` to GitHub Pages; the root `vercel.json` remains an alternative
static host config. Because it imports the built `dist/index.mjs` directly, it
also dogfoods the raw browser bundle (relative assets, MIME types and Range
requests).

### 7.12 Tooling & repository

- Bun workspaces (package manager), Turborepo (task graph + cache), Changesets
  (lockstep versions), Biome (format + lint), TypeScript 5.9.3 (types; TS 7 triggers a
  tsdown experimental warning), tsdown (bundles and declarations; web bundle inlines
  `unkernel` and copies `unkernel.wasm` and `alpine.erofs` from `distros/`).
- Node >= 24.20 for runtime and tests (`.nvmrc` 24.24.0); tests run with `node --test`
  directly on TypeScript sources (erasable syntax only).
- Repo layout:

```
package.json · turbo.json · biome.json · tsconfig.base.json · .nvmrc · LICENSE
packages/core   @nocket/core    src/ test/
packages/node   @nocket/node    src/ test/
packages/cli    @nocket/cli     src/ test/
packages/web    @nocket/web     src/ test/ scripts/
packages/mcp    @nocket/mcp     src/ test/
apps/demo       @nocket/demo    static Vercel demo: index.html, app.mjs, styles.css, build.mjs, serve.mjs, test/
distros/        alpine-<engine>.erofs (source image copied into @nocket/web/dist)
examples/       node.mjs (after build)
docs/           superpowers/specs · superpowers/plans · research
vercel.json     Vercel config: build:demo + output apps/demo/dist
.github/workflows/ci.yml
```

- Engine fork `mavec-ai/unkernel` (GPL-2.0) is a CI follow-up: the packages pin the
  published `unkernel` package and record it in `THIRD-PARTY.md` + `LICENSE`. `nocket`
  itself is MIT.
- Releases use Changesets on GitHub Actions (`release.yml`: select mode → version PR
  → check/build/pack → publish) with npm trusted publishing (OIDC) and provenance;
  `id-token: write` exists only on the publish job. Setup and operating notes live in
  `docs/RELEASING.md`.
- Browser suites default to system Chrome and accept
  `NOCKET_BROWSER=chrome|chromium|firefox|webkit|all`; CI installs Playwright Firefox
  and WebKit with dependencies and runs both `test:browser` and `test:demo` with
  `NOCKET_BROWSER=all` (Chrome, Firefox 162, WebKit 27.2). The demo's static server
  unit tests run as `@nocket/demo`'s `test:unit` in the normal unit pass.

### 7.13 MCP server (`@nocket/mcp`)

- Separate workspace package (bin `nocket-mcp`), depending on `@nocket/node`, the
  MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.6.0, stdio transport) and
  zod v4. No MCP dependency leaks into core/node/web/cli.
- Safe defaults: `@nocket/alpine`, ephemeral storage, network off, no host mounts,
  1024 MiB / 1 CPU, 2 min default exec timeout (tool requests up to 10 min), 1 MiB
  output cap per stream, 15 min idle auto-stop, serialized tool calls. Lazy boot on
  first machine tool; shutdown on stdin EOF/SIGINT/SIGTERM stops the machine and
  releases its storage lock.
- Tools: `sandbox_status` (read-only, does not reset idle timer), `sandbox_boot`,
  `sandbox_stop`, `sandbox_exec` (`sh -lc`, optional cwd/timeoutMs/maxOutputBytes/
  stdin; non-zero exit is a normal result with stdout/stderr/exit line; Nocket
  errors are `isError` tool errors), `sandbox_read_file`/`sandbox_write_file`
  (UTF-8 text; relative paths resolve against `/work`; paths passed as positional
  args and content via stdin so shell metacharacters stay literal; output bounded
  by maxOutputBytes; write creates parents).
- Opt-in flags: `--template`, `--storage`, `--memory`, `--cpus`, `--net off|on`,
  `--allow`/`--deny` (imply `--net on`; `--net off` conflicts), `--mount
  <guest=host>` (read-write host directory; validated at boot), `--cache-dir`,
  `--idle-timeout`, `--exec-timeout`, `--max-exec-timeout`, `--max-output-bytes`.
- Tests use `@modelcontextprotocol/client` over real stdio against real Nocket
  machines: tool listing, status, exec/stdin/delete/scripts, write/read bounds,
  timeout/output errors, host mount visibility, persistent storage + lock
  conflicts + cleanup, idle timeout, offline Alpine boot from a seeded cache, CLI
  help/version/usage errors.

## 8. Milestones

- **M0 — Engine pin:** pin `unkernel@0.3.0-261211-8c60aa6`, record license/source offer.
  Forking and CI-building the engine from patches is a follow-up on Linux CI.
- **M1 — Core implementation (0.1.0):** `@nocket/core`, `nocket` (Node SDK + CLI),
  `@nocket/web`, built-in templates, tests, docs, CI.
- **M2 — Two-template refactor & storage safety (0.2.0):** only `@nocket/base` and
  `@nocket/alpine`; `E_STORAGE` with metadata, locking and resume semantics; streaming
  `run`; signal-safe interactive shell; policy SNI/Host binding; managed net backend
  facade; fresh review fixes; packages split into `@nocket/node` (Node SDK + runtime)
  and `@nocket/cli`, published on npm alongside `@nocket/core` and `@nocket/web`.
- **0.4.0 — Agent sandbox & storage lifecycle:** `@nocket/mcp` stdio MCP server;
  storage list/remove/export/import with `.nocket` archives in Node CLI/SDK and
  `@nocket/web`; browser worker/OPFS research doc.
- **M2 next — Browser parity & Android:** IndexedDB persistent storage (Web Locks,
  metadata), storage backups, bundled same-origin Alpine image, worker-hosted kernel
  with inline fallback (Phase B) and opt-in OPFS storage with atomic imports and
  snapshot-safe IDB→OPFS migration (Phase C) in `@nocket/web` are implemented;
  remaining: Kotlin library, headless WebView host with COOP/COEP, native socket
  `NetBackend` over a socket bridge, lifecycle snapshot/resume.
- **M3 — iOS:** Swift Package (`WKWebView`, `WKURLSchemeHandler`, `Network.framework`
  backend).
- **M4 — Extensions & wrappers:** community templates under `@user/*`, plugin API,
  desktop extension (display/input/sound/GL), React Native wrapper, Flutter plugin,
  agent adapter examples.

## 9. Risks & open decisions

- Engine API drift: pinning protects us; upgrades are explicit tasks with the
  integration suite as the gate.
- `@nocket/alpine` depends on the engine's distro image: Node downloads it from the
  release location on first use (`nocket template install @nocket/alpine` pre-fetches
  it), the browser ships a pinned copy in `@nocket/web`'s `dist/alpine.erofs` (Range
  requests required), and `{ url, sha256 }` / `{ path }` allow self-hosted images. If
  engine or host constraints require it, the browser default can move to a CDN URL by
  changing one constant and hosting the same verified file.
- Storage metadata is versioned (browser record v2; v1 legacy read compatibility;
  archives fixed at `NOCKET-STORAGE-BACKUP 1`); future format changes must migrate or
  reject cleanly (never silently reinterpret).
- Browser storage is origin-scoped with IndexedDB default and opt-in OPFS
  (worker-hosted kernel with inline fallback); OPFS requires worker/secure/no-custom-
  net contexts and migration is one-way (export/import copy for downgrade). Cross-tab
  coordination beyond Web Locks and further backup/export extensions remain future
  work.
- The browser bundle carries `alpine.erofs` (~4 MB), which requires a Range-capable
  static host; servers that ignore `Range` fail Alpine boot with a typed `E_TEMPLATE`
  hint. `@nocket/base` needs no image. `apps/demo` is configured for Vercel static
  hosting (`vercel.json`); after each deployment check `206` + `Content-Range` on
  `/nocket/alpine.erofs` and the JS/wasm MIME types on the live URL (commands in
  `apps/demo/README.md`).
- `@nocket/mcp` is a new npm package: its trusted publisher must be configured
  on npm before the first automated publish (like the other packages).
- Browser Phase B (worker-hosted kernel, inline fallback) and Phase C (opt-in OPFS
  storage, atomic imports, one-way snapshot-safe migration, cross-runtime archives)
  are implemented; the default stays IndexedDB. Storage archives remain the portable
  backup path (`docs/research/2026-12-19-browser-worker-opfs.md`).
- Native shells are honestly out of current scope.
