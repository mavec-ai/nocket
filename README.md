# vmly

**A portable Linux machine in WebAssembly — unified, minimalist, extensible.**

vmly boots a real Linux kernel (compiled to WebAssembly by
[unkernel](https://github.com/pithings/unkernel)) with an unmodified Alpine
aarch64 userland, in Node, in the browser, or inside your own app — through one
small, typed API. Install packages with `apk`, run `python3`, `node`, `npm`,
`ffmpeg`, snapshot a machine and restore it. Everything else is an extension.

```ts
import { Machine } from "vmly"; // Node SDK · "@vmly/web" in browsers

const vm = await Machine.boot({ template: "python-node" });
const answer = await vm.exec("python3 -c 'print(6 * 7)'"); // { stdout: "42\n", stderr: "", exitCode: 0, signal: null }
await vm.fs.write("/work/hello.txt", "hello from the host");
const snap = await vm.snapshot(); // stops the machine at a consistent point
await vm.restore(snap); // back exactly where it stopped
await vm.stop();
```

> **Status — 0.1.0 (M1).** `@vmly/core`, `vmly` (Node SDK + CLI) and `@vmly/web`
> are implemented and tested. They are packaged for release with Changesets;
> until the first `npm publish`, build and use them from this repository (see
> [Development](#development)). Android, iOS, React Native and Flutter shells
> are planned for M2–M4 (see [Roadmap](#roadmap)).

## Why vmly

- **Real Linux, not a syscall emulator.** The kernel (scheduler, MMU, ext4,
  TCP/IP) runs as native wasm; user programs run unmodified through an aarch64
  emulator with a JIT, so `apk`, `python3`, `node`, `npm` and `ffmpeg` work as-is.
- **One API everywhere.** The same `Machine` surface in Node and the browser
  (Swift/Kotlin mirrors planned).
- **Minimalist core.** `boot`, `exec`, `spawn`, `shell`, `fs`, `snapshot`,
  `restore`, `reset`, `expose`, `stop`. Headless: no desktop, no GL/Vulkan.
- **Templates.** `python-node` and `ffmpeg` are one option away and cached after
  the first use — or installed once into persistent storage.
- **Typed errors with hints.** Every failure is a `MachineError` with a stable
  code, a readable message and an actionable hint. Guest non-zero exits are
  results, not errors.
- **Clean licensing.** Our code is MIT; the pinned engine and Alpine image are
  GPL-2.0 with a source offer (see [License](#license)).

## Quick start (from this repository)

```sh
# Node >= 24.20 is required (JSPI). The repo pins 24.24.0 in .nvmrc; Bun runs the tooling.
bun install
bun run build
node examples/node.mjs
```

Use the SDK:

```js
// Node (ESM)
import { Machine } from "./packages/cli/dist/index.mjs";

const vm = await Machine.boot(); // base shell, 512 MiB, 1 CPU, ephemeral
console.log((await vm.exec("uname -a")).stdout);
await vm.stop();
```

Or the CLI:

```sh
node packages/cli/dist/cli.mjs run "uname -a"
node packages/cli/dist/cli.mjs run --template python-node "python3 -c 'print(6 * 7)'"
node packages/cli/dist/cli.mjs                       # interactive shell (Ctrl-] quits)
```

In a browser (JSPI required: Chrome/Edge 137+, Firefox 153+, Safari 27+):

```html
<script type="module">
	import { Machine } from "/packages/web/dist/index.mjs";
	const vm = await Machine.boot();
	console.log((await vm.exec("uname -s")).stdout); // Linux
	await vm.stop();
</script>
```

Serve the repository root over HTTP and open `examples/web.html` for a runnable
demo (`python3 -m http.server 8000`).

## API

`Machine.boot(options?)` creates a running machine. Everything else is a method
on it. The same types ship as `.d.mts` in every package.

### `Machine.boot(options?)`

All options are optional and validated before anything boots.

| Option       | Type                                                                     | Default              | Notes                                                                              |
| ------------ | ------------------------------------------------------------------------ | -------------------- | ---------------------------------------------------------------------------------- |
| `template`   | `"base" \| "alpine" \| "python-node" \| "ffmpeg" \| { url } \| { path }` | `"base"`             | Built-in recipes and distro image references — see [Templates](#templates).        |
| `memoryMiB`  | integer 64–65536                                                         | `512`                | Ephemeral recipe snapshots are fixed at 512 MiB.                                   |
| `cpus`       | integer 1–16                                                             | `1`                  | Ephemeral recipe snapshots are fixed at 1 CPU.                                     |
| `storage`    | `"ephemeral" \| "persist" \| { name }`                                   | `"ephemeral"`        | `"persist"` names the disk after the template.                                     |
| `net`        | `"auto" \| "off" \| NetBackend`                                          | `"auto"`             | Node auto = host sockets; web auto = off.                                          |
| `policy`     | `{ allow?: string[]; deny?: string[] } \| NetPolicy`                     | —                    | Network allow/deny policy (TLS SNI / HTTP Host sniffing).                          |
| `mounts`     | `Record<string, FsSource>`                                               | `/work` = `MemoryFs` | Host filesystems mounted in the guest. `/work` always exists.                      |
| `onProgress` | `(event: { stage, detail? }) => void`                                    | —                    | Stages: `support`, `template`, `download`, `boot`, `install`, `snapshot`, `ready`. |
| `signal`     | `AbortSignal`                                                            | —                    | Cancels boot, template installation and snapshot building.                         |

### Machine

| Member                                     | Description                                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exec(command, options?)`                  | Runs `sh -lc <command>` with cwd `/work`. Resolves `{ stdout, stderr, exitCode, signal }`; non-zero exits resolve.                                      |
| `exec(file, args, options?)`               | Runs a program directly (no shell). A missing binary rejects with `E_NOT_FOUND`.                                                                        |
| `spawn(command \| file, [args,] options?)` | Starts a program on pipes; returns `{ pid, stdin, stdout, stderr, exited, kill(), close() }` with Web Streams.                                          |
| `shell(options?)`                          | Opens an interactive login shell on a pty; returns `{ pid, output, write(), resize(), kill(), exited }`.                                                |
| `fs.read/readText/write/list`              | Host mounts only (`/work` and custom mounts), never the guest root. Paths are guest-absolute; escapes are `E_PATH`. `write` creates parent directories. |
| `snapshot()`                               | Saves state and **stops** the machine at a consistent point. Returns `{ bytes, fingerprint, memoryMiB, cpus }`.                                         |
| `restore(snapshot \| bytes)`               | Resumes from a snapshot (stops a running machine first).                                                                                                |
| `reset()`                                  | Stops and boots again with the original options; host mounts and persistent storage are kept.                                                           |
| `expose(port)`                             | Exposes a guest TCP port: on Node a real loopback `url` plus `fetch()`; on web `fetch()` only. Endpoints close on `stop`, `reset`, `restore`.           |
| `stop()`                                   | Graceful poweroff, falling back to a hard stop after 2 s. Idempotent.                                                                                   |
| `info`                                     | `{ name, version, engine, template, memoryMiB, cpus, storage, network, state, transport }`.                                                             |
| `state`                                    | `"running"` or `"stopped"` (flips automatically when the guest exits).                                                                                  |

`exec` options: `{ cwd = "/work", env, user, input, timeout, signal }`.
`timeout` kills the command and rejects with `E_TIMEOUT`; `signal` rejects with
`E_ABORTED`. Unknown options are rejected (`E_OPTION`) — nothing is silently
ignored.

## Templates

A template is a recipe: a base distro plus apk packages and verification
commands.

| Name          | What it gives you                                                      |
| ------------- | ---------------------------------------------------------------------- |
| `base`        | Base shell: busybox + unkernel guest tools (no distro image, instant). |
| `alpine`      | Alpine Linux 3.24 with `apk` (`sudo apk add …`).                       |
| `python-node` | Alpine with `python3`, `nodejs`, `npm`.                                |
| `ffmpeg`      | Alpine with `ffmpeg`.                                                  |

How recipe templates boot:

- **Ephemeral (default):** the first boot downloads the Alpine image (once, ~2.5 MB),
  runs `apk add --no-cache …` as root, verifies the tools, snapshots the machine
  and caches the encoded snapshot under `<cache>/templates/<engine>/`. Later boots
  restore that snapshot in a fraction of a second with **no** installation.
  - Snapshot templates are built with **512 MiB**, **1 CPU**, a network device and
    `/work`. Asking for a different `memoryMiB` or `cpus` is rejected (`E_OPTION`)
    with a hint to use `alpine` + storage instead. `net: "off"` keeps the device
    contract by restoring with a blocking backend (all connections and DNS are
    refused; `info.network` reports `"off"`).
  - Without a cached snapshot and without network (or with `net: "off"`), boot
    fails with `E_TEMPLATE` and a hint to prebuild (`vmly template build <name>`).
  - Building a snapshot uses the machine's own network configuration — `net:
    "auto"`, your custom `NetBackend`, and your `policy`. A restrictive allow list
    must permit the Alpine mirrors, or prebuild the template with `vmly template
    build <name>` first. Nothing bypasses `net` or `policy`.
- **Persistent (`storage: "persist"` or `{ name }`):** boots Alpine cold with a
  persistent ext4 data disk (created once from the engine bundle, 4 GiB sparse).
  A marker in `/var/lib/vmly/templates` records installed recipes; missing ones
  are installed once into the disk and verified. Later boots skip installation and
  keep every file. Named storage accumulates packages across templates, and cold
  options (`memoryMiB`, `cpus`, `net`) are unrestricted.
- **Distro references:** `{ url: "https://…/image.erofs", sha256? }` (HTTPS only)
  or `{ path: "/…/image.erofs" }` (Node) cold-boot a distro image directly.

Cache location: `VMLY_CACHE_DIR`, else `$XDG_CACHE_HOME/vmly`, else
`~/.cache/vmly`. Persistent data disks live in `<cache>/storage/<name>.img`;
template snapshots in `<cache>/templates/<engine>/`; Alpine images in
`<cache>/distros/`.

## Snapshots, restore and reset

- `snapshot()` takes a consistent snapshot **and stops the machine** (`state` becomes
  `"stopped"`). Persist `snapshot.bytes` (a `Uint8Array`) anywhere; `restore()`
  accepts the `Snapshot` object or its bytes.
- A restore needs the same engine build, devices, CPU count and mount paths. The
  original machine configuration is reused automatically, including fresh network
  backends and the same host mounts (mount contents are **not** part of a snapshot).
- Data disks are not copied into snapshots: a snapshot of a machine with a
  writable persistent data disk is only restorable while that disk has not been
  written since the snapshot. The engine's reason is surfaced as `E_SNAPSHOT` —
  never silently retried. In-memory disks (`{ kind: "file", snapshot: true }`)
  cannot be snapshotted at all (`E_SNAPSHOT` with a hint).
- `reset()` re-boots with the original options. In-memory and root-overlay changes
  are gone; host mounts and persistent storage are kept (a data disk is storage,
  not RAM).

## Network and policy

- `net: "auto"` uses real host sockets on Node (TCP, UDP, real DNS, half-close);
  on the web it means no network (pass a `NetBackend`, e.g. `wispBackend("wss://…")`
  re-exported from `@vmly/web`). A custom backend you pass stays yours: the kernel
  gets a per-run facade, so `restore()` and `reset()` reuse your backend instead of
  a closed one.
- `policy` wraps the backend with the engine's `policyBackend`:
  - `{ allow: ["example.com", "*.example.org"], deny: [...] }` — deny wins; unknown
    fields are rejected (`E_OPTION`). With `allow` present anything unmatched is
    refused (fail closed). Matching uses the sniffed TLS SNI / HTTP `Host`, then the
    last resolved DNS name, then the destination IP. `*.example.com` matches
    subdomains only, never `example.com` or `evil-example.com`.
  - **Binding:** when `allow` matches the sniffed name, the connection is redirected
    to that name, so the backend dials the authorized host instead of a guest-chosen
    IP — forging an allowed SNI/`Host` cannot tunnel to another host. Matches on the
    resolved DNS name or an explicit IP are already tied to the resolved/listed
    destination.
  - A `deny`-only rule filters names visible in DNS, SNI and `Host`; it is not a
    complete egress boundary (a guest can still connect directly to an unlisted IP).
    Use `allow` for an enforceable allow list.
  - A function `(info) => boolean | { host?, port? }` is passed through as the
    engine's `NetPolicy`.
- Guests reach host servers through `expose(port)` (vsock), not by dialing the host.

## Errors

All API failures are `MachineError` (`isMachineError(e)`); each has `code`,
`message`, optional `hint` and `cause`.

| Code            | Meaning                                                                             |
| --------------- | ----------------------------------------------------------------------------------- |
| `E_UNSUPPORTED` | Engine or platform lacks a capability (missing JSPI, persistent storage on web, …). |
| `E_OPTION`      | Invalid option or invalid use in the current state (e.g. machine stopped).          |
| `E_TEMPLATE`    | Unknown/unavailable template, recipe build or verification failure.                 |
| `E_BOOT`        | Kernel boot failure.                                                                |
| `E_TIMEOUT`     | Command timed out.                                                                  |
| `E_ABORTED`     | Aborted through an `AbortSignal`.                                                   |
| `E_NOT_FOUND`   | Program or file not found.                                                          |
| `E_IO`          | Filesystem or I/O failure.                                                          |
| `E_NETWORK`     | Guest server connection failure (`expose`).                                         |
| `E_SNAPSHOT`    | Snapshot/restore rejected (invalid bytes, disk changed, device/mount/CPU mismatch). |
| `E_PATH`        | Path outside host mounts or not absolute.                                           |
| `E_INTERNAL`    | Unexpected error (always carries `cause`).                                          |

## CLI

```text
vmly [options]                       interactive Linux shell (Ctrl-] to quit)
vmly run [options] "<command>"       run one command, stream output, exit with its code
vmly run --json "<command>"          print {"stdout","stderr","exitCode","signal"}
vmly template list                   list built-in templates
vmly template build <name>           prebuild/cache a template
vmly --help | --version
```

Flags: `-t, --template <name>`, `--memory <MiB>`, `--cpus <n>`,
`--storage <name>`, `--ephemeral`, `--workdir <dir>` (mounted at `/work`,
default: current directory), `--no-net`, `--port <port>` (interactive shell,
repeatable), `--json`, `-q, --quiet`, `-h, --help`, `-v, --version`.

- CLI runs are **ephemeral** unless `--storage <name>` is given.
- `run` streams stdout/stderr live through `spawn()` (no output buffer limit);
  `--json` buffers through `exec()` and prints one JSON line. `run` propagates the
  guest exit code (signal-ended: `128 + signal`); CLI and boot failures exit `1`,
  usage errors `2`, aborts `130`. `SIGINT`/`SIGTERM` stop the machine gracefully.
- Banner and progress appear only on a TTY (stderr) and never with `--json` or
  `--quiet`; `NO_COLOR` disables colors.
- The interactive shell requires a TTY on stdin and stdout; Ctrl-] (exit 0) or
  `SIGHUP`/`SIGINT`/`SIGTERM` (exit `128 + signal`) shut the machine down cleanly
  and always restore the terminal's raw mode.

## Platform support

| Platform               | Package              | Engine requirement                                          | Notes                                                                                                           |
| ---------------------- | -------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Node.js (macOS, Linux) | `vmly`, `@vmly/core` | Node ≥ 24.20 with JSPI (tested on 24.24.0)                  | Full feature set. Windows is untested.                                                                          |
| Browsers               | `@vmly/web`          | Chrome/Edge 137+, Firefox 153+, Safari 27+ (iOS/iPadOS 27+) | Base shell, `{ url }` distro, `fs`, snapshots, `expose().fetch`. No persistent storage or recipe templates yet. |

Known limits inherited from the engine: no IPv6; no inbound connections except
through `expose()`; CPU-heavy work (e.g. video transcoding) is much slower than
native because user code is emulated; FP/AdvSIMD floating point runs in the
interpreter.

## Roadmap

- **M1 (this repo)** — core, Node SDK + CLI, web SDK, templates, tests, docs, CI.
- **M2 — Android & browser persistence:** Kotlin library, headless WebView host
  with COOP/COEP, native socket `NetBackend` over a bridge, lifecycle
  snapshot/resume, IndexedDB/OPFS storage, browser template cache.
- **M3 — iOS:** Swift Package (`WKWebView`, `WKURLSchemeHandler`,
  `Network.framework` backend).
- **M4 — Extensions & wrappers:** desktop extension (display/input/sound/GL),
  React Native wrapper, Flutter plugin, agent adapter examples.

## Project layout

```
packages/core   @vmly/core   universal Machine API, errors, templates, policy, fs, runtime contract
packages/cli    vmly         Node runtime, Node SDK, vmly CLI
packages/web    @vmly/web    browser runtime, self-contained bundle + unkernel.wasm
examples/                    node.mjs, web.html
docs/superpowers/            design spec and implementation plan
```

## Development

Requirements: Node ≥ 24.20 (`.nvmrc` pins 24.24.0; JSPI is required to boot
machines) and Bun 1.3.14 for the workspace tooling.

```sh
bun install
bun run lint             # Biome
bun run typecheck        # tsc --noEmit in every package
bun run build            # tsdown bundles + dts (+ copies unkernel.wasm for web)
bun run test:unit        # fast unit tests (no VM)
bun run test:vm          # real base-shell VM tests + CLI process tests (offline)
bun run test:integration # network: templates, persistent storage, expose, policy
bun run test:browser     # Chrome via playwright-core on the built web bundle
bun run check            # lint + typecheck + build + test:unit + test:vm
```

Notes:

- Unit and VM tests run directly on TypeScript sources with `node --test`
  (erasable syntax only; no enums/namespaces).
- `test:integration` sets `VMLY_TEST_NETWORK=1`, uses an isolated temporary cache
  and downloads the Alpine image plus apk packages. `test:browser` needs Chrome
  (`channel: "chrome"`) or a Playwright Chromium (`VMLY_BROWSER_CHANNEL` /
  `CHROME_PATH`).
- Versioning is lockstep across `@vmly/core`, `vmly` and `@vmly/web` via
  Changesets (`bun run changeset`, then `bun run version-packages`).
- `VMLY_DEBUG=1` prints stack traces in CLI error output and engine log lines
  (on Node to stderr; in browsers set `globalThis.VMLY_DEBUG = true`).

## License

- vmly's own code: [MIT](./LICENSE).
- Engine and images: `unkernel@0.3.0-261211-8c60aa6` (`MIT AND GPL-2.0-only`),
  including `unkernel.wasm` and the Alpine image. See
  [THIRD-PARTY.md](./THIRD-PARTY.md) for the GPL source offer and attribution.
