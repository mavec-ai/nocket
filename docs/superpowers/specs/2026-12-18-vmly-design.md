# vmly — Design

**Date:** 2026-12-18
**Status:** Approved (M1 in implementation)
**Repo:** `mavec-ai/vmly` · **npm:** `vmly`, `@vmly/core`, `@vmly/web`

## 1. Intent

vmly is a **portable Linux machine in WebAssembly for many purposes**, delivered as
packages. One engine, one small API, every platform: CLI, Node SDK, browser SDK, and
later Android, iOS, React Native and Flutter.

It is inspired by the _form_ of pi (a minimal, extensible agent harness) — unified,
minimalist, extensible — not by its domain. vmly is not an agent; an agent is one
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
- Templates (named environment recipes) that make "Python + Node" or "ffmpeg" one
  option and survive restarts when storage is persistent.
- Clean, typed errors with stable codes and actionable hints.
- Clean licensing boundary: our packages MIT, engine GPL-2.0-or-later with source offer.

## 3. Non-goals (v0.1 / M1)

- Desktop UI, GL/Vulkan/VA-API, USB, Bluetooth, serial, Tailscale, camera, sound.
- Agent harness / LLM loops (agent adapters are examples/extensions).
- Old engines without JSPI (iOS < 27, Chromium < 137, Firefox < 153, Safari < 27,
  Node < 24.20).
- IPv6, inbound connections, Windows-specific testing.
- Persistent browser storage and browser template builds (M2).
- Native mobile shells (M2/M3): Android library, iOS Swift Package, RN, Flutter.

## 4. Anti-goals

- A fat core or platform-specific API drift.
- Hidden magic: silent downloads, silently discarded data, silently ignored options.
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
    `apk` starts with the `main` repository only. `/etc/kw-apk-enable` adds the lazy
    `community` repository (ffmpeg, npm, …). Root commands can pass `user: "root"`.
  - A persistent data disk is an ext4 image (`kwdata`) created sparse (4 GiB) from the
    datadisk template bundled in the kernel module (`bundledBoot(module).datadisk`,
    `createImageFromKwsparse(path, datadisk)`). With a distro, the root overlay lives on
    that disk under `/data/distros/<name>/`, so installed packages persist.

## 6. Principles

1. **Unified** — one core, one API, one semantics. Platform differences live behind
   runtime adapters, never in the public API.
2. **Minimalist** — one noun (`Machine`), a small set of verbs, headless by default.
   Every option is optional; defaults are good.
3. **Extensible** — adapters (`NetBackend`, `Fs`), templates, examples and future
   platform shells plug in without changing the core.
4. **Clean** — typed errors (`MachineError` with stable codes + hints), frozen public
   export surface, no hidden side effects, no thin packages.
5. **Beautiful, boring UX** — one line to boot, one line to run, readable progress,
   concise help with examples, consistent output.

## 7. Architecture

```
shells:   vmly (CLI + Node SDK)   @vmly/web (browser)   [M2+: Android · iOS · RN · Flutter]
                     └──────────────────┬──────────────────┘
@vmly/core (TS, MIT) — universal, platform-neutral
  Machine: boot · exec · spawn · shell · fs · snapshot · restore · reset · expose · stop
  Runtime adapter interface · template recipes · network policy · error model
                     └──────────────────┬──────────────────┘
host runtime: unkernel JS SDK (MIT, pinned 0.3.0-261211-8c60aa6)
  createKernel · NetStack/NetBackend · disks · mounts (9p) · snapshots · kwtty
                     └──────────────────┬──────────────────┘
engine: unkernel.wasm (GPL-2.0) — Linux 7.3 wasm + kwemu/JIT + drivers + initramfs
```

Only downward dependencies. `@vmly/core` imports only universal exports and types from
`unkernel` plus one platform-specific piece: nothing. Platform packages construct a
`Runtime` and call `createVmly(runtime)` which returns a `Machine` class bound to it.

### 7.1 Packages (dense, not scattered)

| Package         | npm name     | Responsibility                                                                                                                             |
| --------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/core` | `@vmly/core` | Universal `Machine` implementation, error model, templates, policy, fs API, runtime adapter contract. Runtime dependency: `unkernel` only. |
| `packages/cli`  | `vmly`       | Node runtime adapter + Node SDK entry + `vmly` binary (interactive shell, `run`, `template`).                                              |
| `packages/web`  | `@vmly/web`  | Browser runtime adapter, browser entry, self-contained browser bundle + `unkernel.wasm`.                                                   |

Deliberately **not** created: `types`, `utils`, `config`, `templates`, `headless`,
a separate `cli` vs `node` package, or per-adapter packages. Future shells
(`android`, `ios`, `react-native`, `flutter`, `desktop`) arrive in M2–M4 as real,
tested packages only.

### 7.2 Public API

```ts
import { Machine } from "vmly"; // Node (also "@vmly/web" in browsers)

const vm = await Machine.boot(); // base shell, ephemeral, default net
const vm = await Machine.boot({ template: "python-node" });

const r = await vm.exec("python3 -c 'print(6 * 7)'"); // string → sh -lc, cwd /work
const r2 = await vm.exec("python3", ["-c", "print(1)"]); // file + args, no shell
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

| Option       | Type                                                                              | Default              | Notes                                                                               |
| ------------ | --------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------- |
| `template`   | `"base" \| "alpine" \| "python-node" \| "ffmpeg" \| { url, sha256? } \| { path }` | `"base"`             | Recipes install packages once (see 7.3).                                            |
| `memoryMiB`  | number (integer > 0)                                                              | `512`                | Fixed for the run. For an ephemeral recipe snapshot, must match the snapshot (512). |
| `cpus`       | integer 1..16                                                                     | `1`                  | Ephemeral recipe snapshots are built with 1 CPU.                                    |
| `storage`    | `"ephemeral" \| "persist" \| { name }`                                            | `"ephemeral"`        | `persist` uses the template name as storage name.                                   |
| `net`        | `"auto" \| "off" \| NetBackend`                                                   | `"auto"`             | Node auto = host sockets (`directBackend()`); web auto = off.                       |
| `policy`     | `{ allow?: string[]; deny?: string[] } \| NetPolicy`                              | —                    | Applied to the network backend (7.5).                                               |
| `mounts`     | `Record<string, FsSource>`                                                        | `/work` = `MemoryFs` | `/work` always exists; host folders are mounted explicitly.                         |
| `onProgress` | `(event: ProgressEvent) => void`                                                  | —                    | `{ stage, detail? }`.                                                               |
| `signal`     | `AbortSignal`                                                                     | —                    | Cancels boot.                                                                       |

`ProgressEvent.stage`: `"support" | "template" | "download" | "boot" | "install" | "snapshot" | "ready"`.

**`Machine` members:** `exec`, `spawn`, `shell`, `fs` (`read`, `readText`, `write`,
`list`), `snapshot`, `restore`, `reset`, `expose`, `stop`, `info` (read-only),
`state` (`"running" | "stopped"`).

### 7.3 Templates

A template is a **recipe**: base distro + apk packages + optional verify commands.
Built-ins (single source of truth in `packages/core/src/recipes.ts`):

| Name          | Base                     | Packages                   | Verify                                                                |
| ------------- | ------------------------ | -------------------------- | --------------------------------------------------------------------- |
| `base`        | base shell (busybox)     | —                          | —                                                                     |
| `alpine`      | Alpine 3.24 distro image | —                          | —                                                                     |
| `python-node` | alpine                   | `python3`, `nodejs`, `npm` | `python3 -c 'print(6*7)'` → `42`; `node -e 'console.log(6*7)'` → `42` |
| `ffmpeg`      | alpine                   | `ffmpeg`                   | `ffmpeg -version` → `ffmpeg version`                                  |

How a recipe machine boots:

- **Ephemeral (default):** keep a snapshot cache in the runtime's cache dir
  (`templates/<engineVersion>/<name>-<recipeHash>.snapshot`). If present, decode and
  restore it. Otherwise boot Alpine cold, enable the lazy repository, install packages
  as root with `apk add --no-cache`, run verify commands, `snapshot({ stop: true })`,
  encode, store, then restore that snapshot into the running machine. Because the
  snapshot includes a network device and 1 CPU, explicit `memoryMiB !== 512` or
  `cpus !== 1` is rejected with `E_OPTION` and a hint (use `alpine` + `storage` for a
  custom cold boot, or omit them). `net: "off"` restores with a blocking backend (the
  device stays present, all connections/DNS refused) — documented, not hidden.
  Without a cache and without network, boot fails with `E_TEMPLATE` and a hint to build
  the template once (`vmly template build <name>`) or pass a network.
  The builder uses the machine's own network configuration: `net: "auto"` → the
  runtime default, `net: <NetBackend>` → that backend, and `policy` is applied to
  the builder too. A restrictive allow list must therefore permit the Alpine
  mirrors (or the template must be prebuilt with `vmly template build`). There is
  no hidden network path that bypasses `net` or `policy`.
- **Persistent (`storage: "persist"` or `{ name }`):** boot Alpine cold with a
  persistent data disk (created once from the bundled data disk template). A marker
  `/var/lib/vmly/templates` lists installed recipes; for each template package not
  marked, enable the repo, `apk add`, verify, then write the marker. Later boots skip
  installation and keep all files. Named storage accumulates packages and files across
  templates and sessions. Cold options (`memoryMiB`, `cpus`, `net: "off"`) are free.
- `alpine` is always a cold boot (ephemeral or persistent data disk).
- `base` never uses a data disk for root overlay; `persist` attaches a data disk
  (usable for `/data`) if the runtime supports storage.
- `{ url }` / `{ path }` are cold boots of a distro image (no packages, no snapshot).

### 7.4 Snapshots, restore, reset, stop

- `snapshot()` requires a running machine; it snapshots with `stop: true` (the machine
  stops at a consistent point), encodes with `encodeSnapshot`, and returns
  `Snapshot { bytes, fingerprint, memoryMiB, cpus }`. Disks that keep writes in memory
  only are refused by the engine → `E_SNAPSHOT` with hint. `restore()` resumes from the
  same boot configuration (distro, mounts, disks, devices) and wraps engine failures
  (missing mount, device mismatch, CPU mismatch, disk changed) as `E_SNAPSHOT` with the
  engine's reason as message.
- `restore(snapshot | Uint8Array)` works on a stopped machine (and stops a running one
  first). `Snapshot.bytes` alone is sufficient input.
- Persistent data disks make older snapshots invalid once written after the snapshot
  (engine rule); the error is surfaced verbatim, never silently retried.
- `reset()` stops the machine and boots again from its original options. In-memory and
  root-overlay changes are gone; persistent storage is kept (it is a disk, not RAM).
- `stop()` attempts a graceful poweroff and falls back to `kernel.stop()` after 2 s.
  Idempotent.
- Lifecycle operations (`stop`, `reset`, `restore`, `snapshot`, `expose`) are
  serialized per machine: concurrent calls run one after another, never racing
  kernels, disks or endpoints.

### 7.5 Network & policy

- `net: "auto"` → Node: `directBackend()` (real sockets, real DNS, UDP, half-close);
  web: off. `net: "off"` → no network device, except for ephemeral recipe snapshots,
  where the snapshot's network device requires a backend: a blocking backend refuses
  every connect/lookup/UDP. `net: <NetBackend>` uses a user backend. A user backend
  is wrapped per kernel in a managed facade: the engine closing the kernel's network
  tears down the connections opened through that facade without closing the user's
  backend, so `restore()` and `reset()` keep working with the same backend.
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

### 7.6 Filesystem (`machine.fs`)

`fs` exposes the **host mounts** (`/work` and any `mounts`), not the guest root FS.
Paths are guest-absolute and normalized; anything outside a mount is `E_PATH`.
Operations: `read(path): Promise<Uint8Array>`, `readText(path): Promise<string>`,
`write(path, data: string | Uint8Array): Promise<void>`, `list(path): Promise<FsEntry[]>`
(`{ name, type: "file" | "dir" | "symlink" }`, without `.`/`..`). Implemented over the
generic `Fs` interface (`getattr`, `readdir`, `open`, `create`/`open` write,
`FsFile.read/write`). Plain object trees in `mounts` are wrapped in `MemoryFs`.
Guest writes reach hosts immediately; host writes reach the guest within ~1 s (9p
attribute cache, engine behavior — documented, tested with a wait).

### 7.7 Expose

`expose(port)` returns an `Endpoint { port, url?, fetch(path?, init?), close() }`.

- Node runtime opens a real loopback TCP server on an ephemeral port that proxies each
  connection to the guest's `127.0.0.1:port` through the engine's kwtty CONNECT;
  `url` is `http://127.0.0.1:<hostPort>`; `fetch` goes through that URL.
- Web runtime has no host sockets: `url` is `undefined`, `fetch` calls the engine's
  HTTP-over-vsock `kernel.fetch("http://guest:<port><path>")`.
- Endpoints are closed on `stop()`, `reset()`, `restore()`.

### 7.8 Errors

`MachineError extends Error` with `code`, human `message`, optional `hint`, `cause`.

| Code            | Meaning                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------ |
| `E_UNSUPPORTED` | Engine/device/platform lacks a capability (JSPI missing, option unsupported on platform)   |
| `E_OPTION`      | Invalid option or invalid use in the current state (machine stopped, bad path, bad number) |
| `E_TEMPLATE`    | Template/recipe missing, unknown, or cannot be built                                       |
| `E_BOOT`        | Kernel boot failure not covered by a more specific code                                    |
| `E_TIMEOUT`     | Command timeout                                                                            |
| `E_ABORTED`     | Aborted through `signal`                                                                   |
| `E_NOT_FOUND`   | Program or file not found                                                                  |
| `E_IO`          | Filesystem/IO failure                                                                      |
| `E_NETWORK`     | Guest/server connection failure (`expose` proxy, refused, reset)                           |
| `E_SNAPSHOT`    | Snapshot/restore rejected (disk changed, device/mount mismatch, bad bytes)                 |
| `E_PATH`        | Path outside host mounts or invalid                                                        |
| `E_INTERNAL`    | Unexpected error (always carries `cause`)                                                  |

Guest non-zero exits are **not** errors; they resolve with `exitCode`.

### 7.9 CLI

```
vmly                              # interactive login shell (default template base)
vmly run "<command>"              # one command, streams stdout/stderr, propagates exit code
vmly run --json "<command>"       # prints {"stdout","stderr","exitCode","signal"}
vmly template list                # built-in recipes
vmly template build <name>        # prebuild/cache an ephemeral snapshot template
vmly --help | --version
```

Flags: `-t, --template <name>`, `--memory <MiB>`, `--cpus <n>`, `--storage <name>`
(persistent named storage for this invocation), `--workdir <dir>` (mounted at `/work`,
default: current directory for `vmly` / `vmly run`), `--ephemeral` (force ephemeral
storage), `--no-net`, `--port <guestPort>` (repeatable; prints the host URL),
`--json`, `--quiet`, `--version`, `--help`.

- Default storage for the CLI is **ephemeral** (like `npx unkernel`); a one-line banner
  says so and hints `--storage <name>` for persistence.
- `vmly run` streams stdout/stderr through `spawn()` as data arrives (no output
  buffer limit, real ordering); `--json` runs through `exec()` and prints the one
  JSON line. `SIGINT`/`SIGTERM` stop the machine and exit `128 + signal`.
- `vmly` interactive: raw stdin forwarded to the guest pty, output written to stdout,
  `Ctrl-]` quits gracefully (exit 0), external `SIGINT`/`SIGHUP`/`SIGTERM` quit with
  `128 + signal`; the terminal (raw mode) is always restored, and resize is forwarded.
- Exit codes: `vmly run` propagates the guest exit code (signal-ended → `128 + signal`);
  CLI/option/boot/template failures exit `1`, usage errors `2`, aborted (`--signal`)
  `130`, timeout `124`.
- Colors/ANSI only when `stderr`/`stdout` is a TTY (`NO_COLOR` respected); `--quiet`
  suppresses the banner/progress; progress is a single rewritten stderr line.
- Help is short, with three examples at the bottom.

### 7.10 Web

`@vmly/web` exports `Machine`, `MachineError`, `isMachineError`, `BUILTIN_TEMPLATES`,
types and re-exports `MemoryFs`, `wispBackend`, `fetchRoutes` for convenience. Browser support: JSPI required
(Chrome/Edge 137+, Firefox 153+, Safari 27+). `Machine.boot()` boots the base shell
inline. `template: { url }` cold-boots a hosted distro image. Ephemeral storage,
snapshots, `/work` `MemoryFs`, `expose().fetch`, policy and custom net backends work;
`storage: "persist"` and named recipe templates are rejected with `E_UNSUPPORTED` /
`E_TEMPLATE` and hints (M2). The build emits `dist/web.mjs` (self-contained, `unkernel`
inlined) plus `dist/unkernel.wasm` next to it, with relative chunks inside `dist/` (dynamic
imports are code-split); browser usage is one module import from `dist/`.

### 7.11 Tooling & repository

- Bun workspaces (package manager), Turborepo (task graph + cache), Changesets
  (lockstep versions), Biome (format + lint), TypeScript 7 (types), tsdown (bundles
  and declarations; web bundle inlines `unkernel` and copies `unkernel.wasm`).
- Node >= 24.20 for runtime and tests (`.nvmrc` 24.24.0); tests run with `node --test`
  directly on TypeScript sources (erasable syntax only).
- Repo layout:

```
package.json · turbo.json · biome.json · tsconfig.base.json · .nvmrc · LICENSE
packages/core   @vmly/core    src/ test/
packages/cli    vmly          src/ test/
packages/web    @vmly/web     src/ test/ scripts/
examples/       node.mjs (after build) · web.html
docs/           superpowers/specs · superpowers/plans
.github/workflows/ci.yml
```

- Engine fork `mavec-ai/unkernel` (GPL-2.0) is M0/CI follow-up: this milestone pins the
  published `unkernel` package and records it in `THIRD-PARTY.md` + `LICENSE`. `vmly`
  itself is MIT.

## 8. Milestones

- **M0 — Engine pin:** pin `unkernel@0.3.0-261211-8c60aa6`, record license/source offer.
  Forking and CI-building the engine from patches is a follow-up on Linux CI.
- **M1 — This implementation:** `@vmly/core`, `vmly` (Node SDK + CLI), `@vmly/web`,
  built-in templates, tests (unit + real-VM integration + browser), docs, CI.
- **M2 — Android & browser persistence:** Kotlin library, headless WebView host with
  COOP/COEP, native `NetBackend` over a socket bridge, lifecycle snapshot/resume,
  IndexedDB/OPFS storage, browser recipe cache.
- **M3 — iOS:** Swift Package (`WKWebView`, `WKURLSchemeHandler`, Network.framework
  backend).
- **M4 — Extensions & wrappers:** desktop extension (display/input/sound/GL),
  React Native wrapper, Flutter plugin, agent adapter examples.

## 9. Risks & open decisions

- Engine API drift: pinning protects us; upgrades are explicit tasks with the
  integration suite as the gate.
- Ephemeral recipe snapshots are ~100–160 MB on disk (packages live in the guest RAM
  overlay). Acceptable for M1 local caching; M2 can move shared package storage to a
  data-disk template once cross-platform sparse copies are designed.
- Snapshot templates fix 512 MiB / 1 CPU / presence of a network device. Documented and
  enforced with explicit errors; non-default needs use `alpine` + storage.
- Persistent browser storage and native shells are honestly out of M1 scope.
