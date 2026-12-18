# @nocket/node

[![CI](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml/badge.svg)](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml)
[![npm @nocket/node](https://img.shields.io/npm/v/@nocket/node)](https://www.npmjs.com/package/@nocket/node)

**Nocket for Node.js: a portable Linux machine in WebAssembly — SDK and runtime.**

```ts
import { Machine } from "@nocket/node";

const vm = await Machine.boot({ template: "@nocket/alpine" }); // or the alias "alpine"
await vm.exec("/etc/kw-apk-enable && sudo apk add --no-cache python3 nodejs npm");
const { stdout } = await vm.exec("python3 -c 'print(6 * 7)'"); // "42\n"
const snap = await vm.snapshot();
await vm.restore(snap);
await vm.stop();
```

Per-instance runtime options (for example a dedicated cache directory):

```ts
import { createNode } from "@nocket/node";

const { Machine: TenantMachine } = createNode({ cacheDir: "/var/lib/nocket/tenant-1" });
```

Useful for sandboxes and long-running agents: `await vm.syncMounts()` makes host
writes to mounted folders visible to the next command immediately; `exec()`
accepts `maxOutputBytes` to bound captured stdout/stderr (each stream is killed
at the limit); `vm.info` reports `mounts`, `supports`, `transport` and the
pinned engine version. See the repository guide
[docs/guides/agent-sandbox.md](https://github.com/mavec-ai/nocket/blob/main/docs/guides/agent-sandbox.md).

Requires Node.js >= 24.20 (WebAssembly JSPI). Full Node feature set: real host
sockets (`net: "auto"`), host folder mounts (`nodeFs`), `@nocket/alpine` download
and verification, named persistent storage with metadata and locks, snapshots,
and loopback `expose()` endpoints.

The runtime factory and template helpers used by `@nocket/cli` (and available
for tooling) are exported from the `@nocket/node/runtime` subpath:

```ts
import { createNodeRuntime, resolveCacheDir } from "@nocket/node/runtime";
```

Storage management and backup helpers are exported from the same subpath:

```ts
import { exportStorage, importStorage, listStorages, removeStorage } from "@nocket/node/runtime";

const entries = await listStorages(); // status: ready | in-use | corrupt | missing-disk | orphan
await exportStorage("work", "work.nocket"); // compact sparse archive, refused while in use
await removeStorage("work"); // deletes image, metadata, sidecars; refused while in use
await importStorage("work.nocket", { name: "restored" }); // { force: true } to replace
```

Each helper accepts `{ cacheDir }` to use a cache other than `resolveCacheDir()`.
The `.nocket` archive stores metadata plus a gzipped kwsparse image with a
SHA-256 checksum; it is compatible with `@nocket/web`'s `exportStorage` and
`importStorage` helpers.

There are two official templates: `@nocket/base` (alias `base`, built in) and
`@nocket/alpine` (alias `alpine`, Alpine Linux 3.24 with apk). Install packages
inside the machine: `/etc/kw-apk-enable` adds the community repository (npm,
ffmpeg, …), then `sudo apk add …`.

The command line tool lives in [`@nocket/cli`](https://www.npmjs.com/package/@nocket/cli).

Full documentation: https://github.com/mavec-ai/nocket

License: MIT. The bundled engine (`unkernel`) and Alpine image are GPL-2.0 with
a source offer in `THIRD-PARTY.md`.
