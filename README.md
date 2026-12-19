# Nocket

[![CI](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml/badge.svg)](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[![npm @nocket/node](https://img.shields.io/npm/v/@nocket/node?label=%40nocket%2Fnode)](https://www.npmjs.com/package/@nocket/node)
[![npm @nocket/cli](https://img.shields.io/npm/v/@nocket/cli?label=%40nocket%2Fcli)](https://www.npmjs.com/package/@nocket/cli)
[![npm @nocket/web](https://img.shields.io/npm/v/@nocket/web?label=%40nocket%2Fweb)](https://www.npmjs.com/package/@nocket/web)
[![npm @nocket/core](https://img.shields.io/npm/v/@nocket/core?label=%40nocket%2Fcore)](https://www.npmjs.com/package/@nocket/core)
[![npm @nocket/mcp](https://img.shields.io/npm/v/@nocket/mcp?label=%40nocket%2Fmcp)](https://www.npmjs.com/package/@nocket/mcp)

**A portable Linux machine in WebAssembly — unified, minimalist, extensible.**

Nocket boots a real Linux kernel (compiled to WebAssembly by
[unkernel](https://github.com/pithings/unkernel)) with an unmodified Alpine
aarch64 userland, in Node, in the browser, or inside your own app — through one
small, typed API. Install packages with `apk`, run `python3`, `node`, `npm`,
`ffmpeg`, snapshot a machine and restore it. Everything else is an extension.

```ts
import { Machine } from "@nocket/node"; // Node SDK · "@nocket/web" in browsers

const vm = await Machine.boot({ template: "@nocket/alpine" }); // or the alias "alpine"
const install = await vm.exec("/etc/kw-apk-enable && sudo apk add --no-cache python3 nodejs npm");
const answer = await vm.exec("python3 -c 'print(6 * 7)'"); // { stdout: "42\n", exitCode: 0, … }
await vm.fs.write("/work/hello.txt", "hello from the host");
const snap = await vm.snapshot(); // stops the machine at a consistent point
await vm.restore(snap); // back exactly where it stopped
await vm.stop();
```

> **Status — 0.6.0.** Published on npm: `@nocket/node` (Node SDK + runtime),
> `@nocket/cli` (the `nocket` command), `@nocket/core`, `@nocket/web` (browser SDK)
> and `@nocket/mcp` (the MCP sandbox server). They are versioned in lockstep with
> Changesets. Android, iOS, React Native and Flutter shells are planned for M2–M4
> (see [Roadmap](#roadmap)).

## Why Nocket

- **Real Linux, not a syscall emulator.** The kernel (scheduler, MMU, ext4,
  TCP/IP) runs as native wasm; user programs run unmodified through an aarch64
  emulator with a JIT, so `apk`, `python3`, `node`, `npm` and `ffmpeg` work as-is.
- **One API everywhere.** The same `Machine` surface in Node and the browser
  (Swift/Kotlin mirrors planned).
- **Two honest bases, nothing arbitrary.** `@nocket/base` (base shell) and
  `@nocket/alpine` (Alpine Linux 3.24 with `apk`). Everything else — python, node,
  ffmpeg, … — you install with `apk` or keep in named storage; no hidden
  package lists baked into Nocket.
- **Minimalist core.** `boot`, `exec`, `spawn`, `shell`, `fs`, `snapshot`,
  `restore`, `reset`, `expose`, `stop`. Headless: no desktop, no GL/Vulkan.
- **Safe persistent storage.** Named data disks carry metadata (which base they
  belong to) and an exclusive lock, so two processes cannot corrupt one disk and
  a template/base mismatch fails fast with a clear hint. List, remove, export
  and import storages as compact checksummed `.nocket` archives (Node CLI/SDK
  and browser helpers).
- **Agent sandbox over MCP.** `@nocket/mcp` exposes a safe-by-default Linux
  sandbox to any MCP client: run commands, read/write files, install packages
  and opt in to network, persistent storage and host mounts.
- **Typed errors with hints.** Every failure is a `MachineError` with a stable
  code, a readable message and an actionable hint. Guest non-zero exits are
  results, not errors.
- **Clean licensing.** Our code is MIT; the pinned engine and Alpine image are
  GPL-2.0 with a source offer (see [License](#license)).

## Quick start

Node >= 24.20 is required (JSPI).

```sh
npm install @nocket/node        # Node SDK + runtime
npm install -g @nocket/cli      # optional: the nocket command
```

Use the SDK:

```js
// Node (ESM)
import { Machine } from "@nocket/node";

const vm = await Machine.boot(); // @nocket/base shell, 512 MiB, 1 CPU, ephemeral
console.log((await vm.exec("uname -a")).stdout);
await vm.stop();
```

Or the CLI:

```sh
nocket run "uname -a"
nocket template install @nocket/alpine
nocket run --template alpine "cat /etc/os-release | head -1"
nocket --template alpine --storage work   # interactive shell (Ctrl-] quits)

# or without installing the CLI globally:
npx @nocket/cli run "uname -a"
```

Manage persistent storages:

```sh
nocket storage list
nocket storage export work work.nocket
nocket storage import work.nocket --name restored
nocket storage remove restored
```

Or run Nocket as a stdio MCP server for an AI agent:

```json
{
	"mcpServers": {
		"nocket": {
			"command": "npx",
			"args": ["-y", "@nocket/mcp", "--storage", "work", "--allow", "dl-cdn.alpinelinux.org"]
		}
	}
}
```

See [MCP server](#mcp-server) and [`packages/mcp/README.md`](packages/mcp/README.md)
for the tool and option reference.

For an isolated runtime instance (for example a per-tenant cache directory):

```js
import { createNode } from "@nocket/node";

const { Machine: TenantMachine } = createNode({ cacheDir: "/var/lib/nocket/tenant-1" });
```

In a browser (JSPI required: Chrome/Edge 137+, Firefox 153+, Safari 27+):

```js
import { Machine } from "@nocket/web"; // bundler, or load dist/index.mjs directly
const vm = await Machine.boot();
console.log((await vm.exec("uname -s")).stdout); // Linux
await vm.stop();
```

`Machine.boot()` runs the kernel in a dedicated Web Worker by default and falls
back to the inline page-thread kernel when blob workers are blocked or
unavailable. Use `createWebNocket({ transport: "worker" | "inline" })` to pick one
explicitly; with a Content-Security-Policy allow `worker-src blob:` (details in
[`packages/web/README.md`](packages/web/README.md#worker-transport-csp-and-multi-cpu)).

Try the persistent Alpine demo live at <https://mavec-ai.github.io/nocket/>, or
run it locally. The demo shows the actual worker transport and storage backend
and includes a panel to list storages, export/import `.nocket` archives, remove
storages, and migrate `demo` from IndexedDB to OPFS with progress:

```sh
bun run build:demo   # builds @nocket/web and the static site in apps/demo/dist
bun run demo         # serves it at http://127.0.0.1:4173/ with HTTP Range support
```

The `Demo Pages` workflow (`.github/workflows/pages.yml`) builds `apps/demo/dist`
and deploys it to GitHub Pages on every push to `main` (or manually via
`workflow_dispatch`). The repository root's `vercel.json` remains an alternative
static Vercel config (framework preset "Other", Root Directory at the repository
root). See [apps/demo/README.md](apps/demo/README.md) for local development and
the Range/MIME checks to run on a live deployment.

## API

`Machine.boot(options?)` creates a running machine. Everything else is a method
on it. The same types ship as `.d.mts` in every package.

### `Machine.boot(options?)`

All options are optional and validated before anything boots. Unknown options
are rejected (`E_OPTION`) — nothing is silently ignored.

| Option       | Type                                                                              | Default              | Notes                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `template`   | `"@nocket/base" \| "@nocket/alpine" \| "base" \| "alpine" \| { url } \| { path }` | `"@nocket/base"`     | Official templates or a distro image reference — see [Templates](#templates). Omit it with named `storage` to resume the stored template. |
| `memoryMiB`  | integer 64–65536                                                                  | `512`                | Freely chosen for every template (no snapshot-size restrictions).                                                                         |
| `cpus`       | integer 1–16                                                                      | `1`                  |                                                                                                                                           |
| `storage`    | `"ephemeral" \| "persist" \| { name }`                                            | `"ephemeral"`        | `"persist"` names the disk after the template base (`base`, `alpine`, `custom`). See [Storage](#storage).                                 |
| `net`        | `"auto" \| "off" \| NetBackend`                                                   | `"auto"`             | Node auto = host sockets; web auto = off.                                                                                                 |
| `policy`     | `{ allow?: string[]; deny?: string[] } \| NetPolicy`                              | —                    | Network allow/deny policy (TLS SNI / HTTP Host sniffing).                                                                                 |
| `mounts`     | `Record<string, FsSource>`                                                        | `/work` = `MemoryFs` | Host filesystems mounted in the guest. `/work` always exists.                                                                             |
| `onProgress` | `(event: { stage, detail? }) => void`                                             | —                    | Stages: `support`, `template`, `download`, `boot`, `ready`.                                                                               |
| `signal`     | `AbortSignal`                                                                     | —                    | Cancels boot and distro downloads.                                                                                                        |

### Machine

| Member                                     | Description                                                                                                                                                                                                                                                       |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exec(command, options?)`                  | Runs `sh -lc <command>` with cwd `/work`. Resolves `{ stdout, stderr, exitCode, signal }`; non-zero exits resolve.                                                                                                                                                |
| `exec(file, args, options?)`               | Runs a program directly (no shell). A missing binary rejects with `E_NOT_FOUND`.                                                                                                                                                                                  |
| `spawn(command \| file, [args,] options?)` | Starts a program on pipes; returns `{ pid, stdin, stdout, stderr, exited, kill(), close() }` with Web Streams.                                                                                                                                                    |
| `shell(options?)`                          | Opens an interactive login shell on a pty; returns `{ pid, output, write(), resize(), kill(), exited }`.                                                                                                                                                          |
| `fs.read/readText/write/list`              | Host mounts only (`/work` and custom mounts), never the guest root. Paths are guest-absolute; escapes are `E_PATH`. `write` creates parent directories.                                                                                                           |
| `syncMounts()`                             | Drops guest file caches so host writes to mounted folders are visible to new guest opens immediately (instead of after the 9p cache window). `E_UNSUPPORTED` if the guest cannot drop caches.                                                                     |
| `snapshot()`                               | Saves state and **stops** the machine at a consistent point. Returns `{ bytes, fingerprint, memoryMiB, cpus }`. Releases storage leases.                                                                                                                          |
| `restore(snapshot \| bytes)`               | Resumes from a snapshot (stops a running machine first; reacquires its storage lease).                                                                                                                                                                            |
| `reset()`                                  | Stops and boots again with the original options; host mounts and persistent storage are kept.                                                                                                                                                                     |
| `expose(port)`                             | Exposes a guest TCP port: on Node a real loopback `url` plus `fetch()`; on web `fetch()` only. Endpoints close on `stop`, `reset`, `restore`.                                                                                                                     |
| `stop()`                                   | Graceful poweroff, falling back to a hard stop after 2 s. Idempotent; releases storage leases.                                                                                                                                                                    |
| `info`                                     | `{ name, version, engine, template, memoryMiB, cpus, storage, network, state, transport, mounts, supports }`. `template` is canonical (`@nocket/base`, `@nocket/alpine` or `custom`); `mounts` is sorted guest paths; `supports` is `{ storage, hostEndpoints }`. |
| `state`                                    | `"running"` or `"stopped"` (flips automatically when the guest exits).                                                                                                                                                                                            |

`exec` options: `{ cwd = "/work", env, user, input, maxOutputBytes, timeout, signal }`.
`timeout` kills the command and rejects with `E_TIMEOUT`; `signal` rejects with
`E_ABORTED` (a pre-aborted signal never starts a guest program). stdout and
stderr are each capped at `maxOutputBytes` (positive integer; default 64 MiB):
when either stream exceeds it the program is killed and `exec()` rejects with
`E_IO` — use `spawn()` if you need partial streamed output. Unknown options are
rejected (`E_OPTION`).

Lifecycle operations (`stop`, `reset`, `restore`, `snapshot`, `expose`) are
serialized per machine: concurrent calls run one after another and never race
kernels, disks or endpoints.

## Guides

- [Running untrusted or agent commands in a sandbox](docs/guides/agent-sandbox.md)
- [Persistence, storage, and snapshots](docs/guides/persistence.md)
- [Network and egress policy](docs/guides/network-policy.md)

## Templates

Nocket ships exactly **two official templates**, both built into the engine:

| Template         | Alias    | What it gives you                                                                                                                             |
| ---------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `@nocket/base`   | `base`   | Base shell: busybox and unkernel's guest tools, no distro image. Instant and offline.                                                         |
| `@nocket/alpine` | `alpine` | Alpine Linux 3.24 with `apk`; `/etc/kw-apk-enable` adds the community repo (downloads a ~2.5 MB image once, cached under `<cache>/distros/`). |

There are no built-in package recipes: python, node, ffmpeg and friends are
installed **inside** the machine, so you get the distro's versions and the
familiar package manager:

```sh
/etc/kw-apk-enable                      # adds Alpine's community repository (npm, ffmpeg, …)
sudo apk add --no-cache python3 nodejs npm
sudo apk add --no-cache ffmpeg
```

Alpine boots with its `main` repository only (`python3` and `nodejs` live there);
`/etc/kw-apk-enable` adds the `community` repository from the image, where `npm`
and `ffmpeg` live. With persistent storage the enabled repository and installed
packages stay on disk.

- `template: "python-node"` and `template: "ffmpeg"` are **not** templates; boot
  fails with `E_TEMPLATE` and a hint telling you which `apk add` command to run
  inside `@nocket/alpine`.
- CLI helpers: `nocket template list` (status: `built-in`, `installed`,
  `not installed`), `nocket template install @nocket/alpine` (download/verify the
  image ahead of time; `@nocket/base` is built in and says so), and
  `nocket template remove @nocket/alpine` (delete downloaded artifacts; the
  built-in base cannot be removed).
- Distro image references: `{ url: "https://…/image.erofs", sha256? }` (HTTPS
  only) or `{ path: "/…/image.erofs" }` (Node) cold-boot any erofs/ext4 image.
  `{ url }` needs no `template install` and works in the browser.
- **In the browser (`@nocket/web`):** `@nocket/alpine` boots the copy of the same
  image shipped next to the bundle (`dist/alpine.erofs`), read with HTTP Range
  requests from the same origin — the static server must answer `Range` with
  `206 Partial Content`. The browser has no network device by default
  (`net: "auto"` = off), so `apk add` inside a browser machine needs a
  `NetBackend` such as `wispBackend("wss://…")`.

Cache location: `NOCKET_CACHE_DIR`, else `$XDG_CACHE_HOME/nocket`, else
`~/.cache/nocket`. Distro images live in `<cache>/distros/`; named storages in
`<cache>/storage/`. The default `Machine` shares one cache; `createNode({ cacheDir })`
gives a runtime its own. See [Persistence](docs/guides/persistence.md) for the
storage layout, resume rules, locking, and backup guidance.

## Storage

On Node, persistent storage is a named, sparse 4 GiB ext4 data disk created from
the engine bundle; in the browser (`@nocket/web`) it is an engine data disk kept
in IndexedDB (see the browser bullet below). One storage belongs to **one
template base**:

- `storage: "persist"` → name `base`, `alpine` or `custom` (after the template).
- `storage: { name: "work" }` → that name.
- **With a template:** creates the storage for that base, or resumes it when the
  base matches. A mismatch is rejected with `E_STORAGE` before any download
  (`storage "work" belongs to @nocket/alpine, not @nocket/base`).
- **Without a template** (`Machine.boot({ storage: { name: "work" } })`,
  `nocket --storage work`): resumes the stored template from the disk's metadata;
  a brand-new storage defaults to `@nocket/base`. A storage created from a custom
  distro image cannot be resumed without passing that image again (the CLI only
  accepts official template names, so resume custom-image storages through the
  Node SDK; the CLI error hint says so).
- **Locking:** a locked, open storage is held by exactly one machine. Another
  process (or another machine in the same process) gets `E_STORAGE` (`storage
  "work" is in use by process 12345`). Locks left by dead processes are
  reclaimed automatically; leases are released on `stop()`, `snapshot()`,
  guest exit, `reset()`/`restore()` transitions, and failed boots.
- Files under `/data` (base shell) and the Alpine root overlay (packages
  installed with `apk add`) persist in the storage. `/home/user` persists too.
- Metadata lives next to the disk: `<cache>/storage/<name>.json` (version, name,
  base, template, createdAt). A disk without metadata, metadata without a disk,
  or corrupt metadata is reported as `E_STORAGE` with a hint — never ignored.
- **Browser (`@nocket/web`):** storages are engine data disks kept in **IndexedDB
  by default** or **OPFS (opt-in)** (`createWebNocket({ storageBackend: "opfs" })`),
  with metadata in `localStorage` (`nocket:storage:<name>`) and an exclusive Web
  Lock shared across tabs. Names, `persist` naming, template resume, base mismatch
  and in-use errors work like Node (`E_STORAGE`), and there are no disk or lock
  files. Storage is scoped to the browser origin (not shared across browsers or
  devices); clearing site data removes it. The kernel runs in a dedicated Web
  Worker by default (inline fallback when blob workers are unavailable or blocked
  by CSP; CSP and COOP/COEP notes are in
  [`packages/web/README.md`](packages/web/README.md#worker-transport-csp-and-multi-cpu))
  and attaches the disk from the worker; storage management, archive codecs and
  migration stay on the page thread. `migrateStorage(name)` (or
  `createWebNocket({ migrateToOpfs: true })`) copies an IndexedDB storage to OPFS
  one way while preserving snapshots and checking quota; legacy version-1 metadata
  and `kwdisk:nocket.<name>-v1` disks keep working, and OPFS falls back clearly to
  the default IndexedDB backend when workers/OPFS are unavailable. See
  [`packages/web/README.md`](packages/web/README.md#storage-backends-indexeddb-default-opfs-opt-in).
- **Managing and backing up storages:** `nocket storage list` reports `ready`,
  `in-use`, `corrupt`, `missing-disk` and `orphan` entries; `nocket storage
  remove <name>` deletes a storage (refused while in use); `nocket storage
  export <name> [file]` and `nocket storage import <file> [--name <name>]
  [--force]` write/read compact checksummed `.nocket` archives (gzipped sparse
  kwsparse disk + JSON metadata, validated before replacing anything). The same
  operations are exported from `@nocket/node/runtime` (`listStorages`,
  `removeStorage`, `exportStorage`, `importStorage`) and from `@nocket/web`
  (`exportStorage` returns a `Blob`; `importStorage` accepts `Blob`,
  `ArrayBuffer` or `Uint8Array`). Archives move between Node and the browser.

## Snapshots, restore and reset

- `snapshot()` takes a consistent snapshot **and stops the machine** (`state`
  becomes `"stopped"`). Persist `snapshot.bytes` (a `Uint8Array`) anywhere;
  `restore()` accepts the `Snapshot` object or its bytes.
- A restore needs the same engine build, devices, CPU count and mount paths. The
  original machine configuration is reused automatically, including fresh
  network backends and the same host mounts (mount contents are **not** part of
  a snapshot). Storage disks are reopened and validated again (the lease is
  reacquired; an in-use storage rejects with `E_STORAGE`).
- Data disks are not copied into snapshots: a snapshot of a machine with a
  writable persistent data disk is only restorable while that disk has not been
  written since the snapshot. The engine's reason is surfaced as `E_SNAPSHOT` —
  never silently retried. In-memory disks (`{ kind: "file", snapshot: true }`)
  cannot be snapshotted at all (`E_SNAPSHOT` with a hint).
- `reset()` re-boots with the original options (including a storage resumed
  without a template). In-memory and root-overlay changes are gone; host mounts
  and persistent storage are kept (a data disk is storage, not RAM).
- Snapshots are paused RAM/device state, **not** a backup format: they require
  the same engine and configuration and do not include storage disks. See
  [Persistence](docs/guides/persistence.md) for what to back up.

## Network and policy

> **Security:** on Node, `net: "auto"` (the default) gives the guest real host
> sockets. Boot with `net: "off"` or `policy: { allow: [...] }` when the guest
> should not have full egress; see the
> [network policy guide](docs/guides/network-policy.md) and the
> [sandbox recipe](docs/guides/agent-sandbox.md).

- `net: "auto"` uses real host sockets on Node (TCP, UDP, real DNS, half-close);
  on the web it means no network (pass a `NetBackend`, e.g. `wispBackend("wss://…")`
  re-exported from `@nocket/web`). A custom backend you pass stays yours: the
  kernel gets a per-run facade, so `restore()` and `reset()` reuse your backend
  instead of a closed one.
- `policy` wraps the backend with the engine's `policyBackend`:
  - `{ allow: ["example.com", "*.example.org"], deny: [...] }` — deny wins;
    unknown fields are rejected (`E_OPTION`). With `allow` present anything
    unmatched is refused (fail closed). Matching uses the sniffed TLS SNI / HTTP
    `Host`, then the last resolved DNS name, then the destination IP.
    `*.example.com` matches subdomains only, never `example.com` or
    `evil-example.com`.
  - **Binding:** when `allow` matches the sniffed name, the connection is
    redirected to that name, so the backend dials the authorized host instead of
    a guest-chosen IP — forging an allowed SNI/`Host` cannot tunnel to another
    host. Matches on the resolved DNS name or an explicit IP are already tied to
    the resolved/listed destination.
  - A `deny`-only rule filters names visible in DNS, SNI and `Host`; it is not a
    complete egress boundary (a guest can still connect directly to an unlisted
    IP). Use `allow` for an enforceable allow list.
  - A function `(info) => boolean | { host?, port? }` is passed through as the
    engine's `NetPolicy`.
- Guests reach host servers through `expose(port)` (vsock), not by dialing the
  host.

## Errors

All API failures are `MachineError` (`isMachineError(e)`); each has `code`,
`message`, optional `hint` and `cause`.

| Code            | Meaning                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `E_UNSUPPORTED` | Engine or platform lacks a capability (missing JSPI, host paths on web, browser without IndexedDB/Web Locks, …). |
| `E_OPTION`      | Invalid option or invalid use in the current state (e.g. machine stopped).                                       |
| `E_TEMPLATE`    | Unknown or unavailable template, distro image download failure.                                                  |
| `E_BOOT`        | Kernel boot failure.                                                                                             |
| `E_TIMEOUT`     | Command timed out.                                                                                               |
| `E_ABORTED`     | Aborted through an `AbortSignal`.                                                                                |
| `E_NOT_FOUND`   | Program or file not found.                                                                                       |
| `E_IO`          | Filesystem or I/O failure.                                                                                       |
| `E_NETWORK`     | Guest server connection failure (`expose`).                                                                      |
| `E_SNAPSHOT`    | Snapshot/restore rejected (invalid bytes, disk changed, device/mount/CPU mismatch).                              |
| `E_STORAGE`     | Named storage failure: in use, different base/template, missing or corrupt metadata/image.                       |
| `E_PATH`        | Path outside host mounts or not absolute.                                                                        |
| `E_INTERNAL`    | Unexpected error (always carries `cause`).                                                                       |

## CLI

The CLI ships as [`@nocket/cli`](https://www.npmjs.com/package/@nocket/cli) (binary
`nocket`), a thin package on top of `@nocket/node`: `npm install -g @nocket/cli`
or `npx @nocket/cli …`.

```text
nocket [options]                       interactive Linux shell (Ctrl-] to quit)
nocket run [options] "<command>"       run one command, stream output, exit with its code
nocket run --json "<command>"          print {"stdout","stderr","exitCode","signal"}
nocket template list                   list official templates and install status
nocket template install <name>         download what a template needs (the alpine image)
nocket template remove <name>          remove downloaded template artifacts
nocket storage list [--json]           list named storages and their status
nocket storage remove <name>           delete a named storage (refused while in use)
nocket storage export <name> [file]    export a storage to a .nocket archive
nocket storage import <file> [--name <name>] [--force]
                                       import a storage archive (refuses existing unless --force)
nocket --help | --version
```

Flags: `-t, --template <name>` (`@nocket/base` default, `@nocket/alpine`; aliases
`base`, `alpine`), `--memory <MiB>`, `--cpus <n>`, `--storage <name>`,
`--ephemeral`, `--workdir <dir>` (mounted at `/work`, default: current
directory; symlinks are resolved), `--no-net`, `--allow <host>` / `--deny <host>`
(repeatable network policy rules; cannot be combined with `--no-net`),
`--port <port>` (interactive shell, repeatable), `--json`, `-q, --quiet`,
`-h, --help`, `-v, --version`. On Node the network is on by default; `--allow`
is a fail-closed allow list and `--deny`-only is not a complete egress
boundary — see [Network policy](docs/guides/network-policy.md).

- Runs are **ephemeral** unless `--storage <name>` is given. A storage belongs to
  one template base; `--storage <name>` without `--template` resumes the stored
  template. Without either, the base shell (`@nocket/base`) is used.
- `run` streams stdout/stderr live through `spawn()` (no output buffer limit);
  `--json` buffers through `exec()` and prints one JSON line. `run` propagates
  the guest exit code (signal-ended: `128 + signal`); CLI and boot failures exit
  `1`, usage errors `2`, aborts `130`. `SIGINT`/`SIGTERM` stop the machine
  gracefully.
- Banner and progress appear only on a TTY (stderr) and never with `--json` or
  `--quiet`; `NO_COLOR` disables colors (and ANSI erase sequences).
- The interactive shell requires a TTY on stdin and stdout; Ctrl-] (exit 0) or
  `SIGHUP`/`SIGINT`/`SIGTERM` (exit `128 + signal`) shut the machine down cleanly
  and always restore the terminal's raw mode.

## MCP server

[`@nocket/mcp`](https://www.npmjs.com/package/@nocket/mcp) is a stdio MCP server
(binary `nocket-mcp`) that gives an AI agent one lazy Linux sandbox with tools
`sandbox_status`, `sandbox_boot`, `sandbox_stop`, `sandbox_exec`,
`sandbox_read_file` and `sandbox_write_file`.

- **Safe defaults:** `@nocket/alpine`, ephemeral storage, network **off**, no host
  mounts, serialized calls, bounded time/output, 15-minute idle auto-stop and
  shutdown on stdin EOF/signals that stops the machine and releases its storage.
- **Human-like inside the guest:** delete files, run scripts, start processes and
  `sudo apk add` packages; host files are only touched through an explicit
  read-write `--mount <guest>=<host>`. Enable package installs with `--allow
  dl-cdn.alpinelinux.org` (fail-closed allow list) or `--net on`; keep state with
  `--storage <name>`; pre-install Alpine with `nocket template install @nocket/alpine`.
- See [`packages/mcp/README.md`](packages/mcp/README.md) and the
  [agent sandbox guide](docs/guides/agent-sandbox.md#mcp-server-nocketmcp).

## Platform support

| Platform               | Package                                                      | Engine requirement                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js (macOS, Linux) | `@nocket/node`, `@nocket/cli`, `@nocket/core`, `@nocket/mcp` | Node ≥ 24.20 with JSPI (tested on 24.24.0)                  | Full feature set, plus the MCP agent sandbox server. Windows is untested.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Browsers               | `@nocket/web`                                                | Chrome/Edge 137+, Firefox 153+, Safari 27+ (iOS/iPadOS 27+) | `@nocket/base`, bundled `@nocket/alpine` (Range-capable static host), `{ url }` distro, worker-hosted kernel by default (inline fallback; optional COOP/COEP for shared transport and multi-CPU), persistent storage in IndexedDB by default or opt-in OPFS (Web Locks, list/remove/export/import, one-way snapshot-safe IDB→OPFS migration with progress/quota checks), `fs`, snapshots, `expose().fetch`, policy/custom `NetBackend` (inline transport; incompatible with OPFS). No host sockets, `{ path }` or browser network by default. |

Known limits inherited from the engine: no IPv6; no inbound connections except
through `expose()`; CPU-heavy work (e.g. video transcoding) is much slower than
native because user code is emulated; FP/AdvSIMD floating point runs in the
interpreter. In the browser the default Alpine image lives next to the bundle
and needs a Range-capable static server; guest networking is off unless a
`NetBackend` is supplied. The browser suites run in system Chrome plus
Playwright Firefox 162 and WebKit 27.2 (Safari 27.2 engine) on every CI run with
`NOCKET_BROWSER=all`; the pinned Chromium build is 161.

## Roadmap

- **M1** — core, Node SDK + CLI, web SDK, tests, docs, CI.
- **M2 (0.2.0)** — official templates reduced to `@nocket/base` and `@nocket/alpine`;
  named storage metadata, locking and resume semantics; streaming `run` and
  signal-safe interactive shell; hardened policy binding; fresh review fixes;
  packages split into `@nocket/node` (Node SDK + runtime) and `@nocket/cli` (CLI),
  published on npm.
- **0.4.0 — Agent sandbox & storage lifecycle:** `@nocket/mcp` stdio MCP server
  with safe defaults, serialized tools, idle shutdown and real-VM tests; storage
  management and `.nocket` sparse backup archives in Node CLI/SDK and `@nocket/web`.
- **M2 next — Browser parity & Android:** browser persistent storage
  (IndexedDB + Web Locks), bundled Alpine image, storage backups, the
  worker-hosted kernel (Phase B: worker default with inline fallback) and opt-in
  OPFS storage with one-way migration/atomic imports (Phase C) in `@nocket/web`
  are implemented; remaining: Kotlin library, headless WebView host with
  COOP/COEP, native socket `NetBackend` over a bridge, lifecycle snapshot/resume.
- **M3 — iOS:** Swift Package (`WKWebView`, `WKURLSchemeHandler`,
  `Network.framework` backend).
- **M4 — Extensions & wrappers:** community templates, plugin API, desktop
  extension (display/input/sound/GL), React Native wrapper, Flutter plugin.

## Project layout

```
packages/core   @nocket/core   universal Machine API, errors, templates, policy, fs, storage contract
packages/node   @nocket/node   Node runtime + Node SDK (Node SDK API; runtime helpers at ./runtime)
packages/cli    @nocket/cli    nocket CLI (args, UI, shell/run/template; depends on @nocket/node)
packages/web    @nocket/web    browser runtime, storage + archive helpers, bundle + unkernel.wasm + alpine.erofs
packages/mcp    @nocket/mcp    stdio MCP server for AI agent sandboxes (bin: nocket-mcp)
apps/demo       @nocket/demo   static Vercel demo (persistent @nocket/alpine, storage panel/OPFS), Range preview server, browser tests
distros/                     pinned Alpine distro image copied into @nocket/web's dist
examples/                    node.mjs
docs/guides/                 sandbox, persistence, network policy recipes
docs/research/               browser persistence and worker/OPFS research notes
docs/RELEASING.md            Changesets + npm trusted publishing
docs/superpowers/            design spec, plans, research notes
vercel.json                  Vercel build/output config for apps/demo/dist
```

## Development

Requirements: Node ≥ 24.20 (`.nvmrc` pins 24.24.0; JSPI is required to boot
machines) and Bun 1.3.14 for the workspace tooling.

```sh
bun install
bun run build            # tsdown bundles + dts (+ wasm/alpine for web; builds apps/demo)
bun run build:demo       # build @nocket/web + the static demo only
bun run demo             # serve apps/demo/dist with Range support (http://127.0.0.1:4173/)
node examples/node.mjs   # SDK smoke example (after build)
bun run lint             # Biome
bun run typecheck        # tsc --noEmit in every package
bun run test:unit        # fast unit tests (no VM), including the demo Range static server
bun run test:vm          # real base-shell VM tests, CLI process tests and MCP stdio tests (offline)
bun run test:integration # network: alpine template, storage resume, expose, policy, CLI template install
bun run test:browser     # web bundle browser suite (NOCKET_BROWSER selects chrome|chromium|firefox|webkit|all)
bun run test:demo        # demo browser suite (same NOCKET_BROWSER selector)
bun run check            # lint + typecheck + build + test:unit + test:vm
```

Notes:

- Unit and VM tests run directly on TypeScript sources with `node --test`
  (erasable syntax only; no enums/namespaces).
- `test:integration` sets `NOCKET_TEST_NETWORK=1`, uses an isolated temporary cache
  and downloads the Alpine image plus apk packages. `test:browser` and `test:demo`
  default to system Chrome (`NOCKET_BROWSER=chrome`; `CHROME_PATH` overrides the
  executable, or use `chromium` for Playwright's Chromium build) and accept
  `NOCKET_BROWSER=firefox`, `webkit` or `all`. Firefox and WebKit need
  `node node_modules/playwright-core/cli.js install firefox webkit`; CI runs all
  three engines with `NOCKET_BROWSER=all`.
- Versioning is lockstep across `@nocket/core`, `@nocket/node`, `@nocket/cli`,
  `@nocket/web` and `@nocket/mcp` via Changesets; releases are published from
  GitHub Actions with npm trusted publishing (OIDC) and provenance — see
  [docs/RELEASING.md](./docs/RELEASING.md).
- `NOCKET_DEBUG=1` prints stack traces in CLI error output and engine log lines
  (on Node to stderr; in browsers set `globalThis.NOCKET_DEBUG = true`).

## License

- Nocket's own code: [MIT](./LICENSE).
- Engine and images: `unkernel@0.3.0-261211-8c60aa6` (`MIT AND GPL-2.0-only`),
  including `unkernel.wasm` and the Alpine image. See
  [THIRD-PARTY.md](./THIRD-PARTY.md) for the GPL source offer and attribution.
