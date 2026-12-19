# Persistence, storage, and snapshots

Nocket has two different persistence mechanisms. They solve different problems
and should not be confused.

## Named storage (a disk that survives stop/start)

On Node.js, a storage is a sparse 4 GiB ext4 data disk created from the engine
bundle. It lives under `<cache>/storage/` (`NOCKET_CACHE_DIR`, else
`$XDG_CACHE_HOME/nocket`, else `~/.cache/nocket`). Browser storage uses
IndexedDB instead; see [Browser storage](#browser-storage-nocketweb) below.

```
<cache>/storage/<name>.img    the data disk
<cache>/storage/<name>.json   metadata: name, template base, template, createdAt
<cache>/storage/<name>.lock   held while a running machine has it open
```

- `storage: "persist"` names the disk after the template base (`base`,
  `alpine`, or `custom`).
- `storage: { name: "work" }` uses that name.
- `storage: "ephemeral"` (default) creates no disk.
- One storage belongs to one template base. Opening it with a different base
  fails before any download with `E_STORAGE` (`storage "work" belongs to
  @nocket/alpine, not @nocket/base`).
- `Machine.boot({ storage: { name: "work" } })` **without** `template` resumes
  the template recorded in the storage metadata; a brand-new storage defaults
  to `@nocket/base`. A storage created from a custom `{ url }`/`{ path }` image
  cannot be resumed without passing that image again.
- Exactly one running machine may hold a storage at a time. A second process
  (or a second machine in the same process) gets `E_STORAGE` "in use by process
  N". Locks left by dead processes are reclaimed automatically. `stop()`,
  `snapshot()`, a natural guest exit, and failed boots release the lease.
- On the base shell the disk is mounted at `/data`; on Alpine the disk also
  carries the root overlay (`/data/distros/alpine/`), so packages installed with
  `apk add` persist.
- Host folders mounted with `nodeFs()` are a separate mechanism: their files
  live on the host and are not copied into storage. Use `syncMounts()` after
  host writes when guest commands must see them immediately.

### Managing and backing up storages (Node)

```sh
nocket storage list [--json]              # NAME, TEMPLATE, CREATED, USED, STATUS
nocket storage export <name> [file]       # compact .nocket archive (default <name>.nocket)
nocket storage import <file> [--name <name>] [--force]
nocket storage remove <name>
```

- `list` reports `ready`, `in-use` (with the holding PID), `corrupt`,
  `missing-disk` and `orphan`. Corrupt/orphan/missing entries can be removed
  with `nocket storage remove` (it deletes the metadata, disk image and
  snapshot sidecar `.img.kwsnap`).
- `export` and `remove` acquire the same exclusive lock as boot, so they are
  refused with `E_STORAGE` while a machine is running. Stop the machine first.
- `export` writes a compact portable archive: magic
  `NOCKET-STORAGE-BACKUP 1`, a JSON header (metadata plus disk size, non-zero
  block count and SHA-256) and a gzipped engine kwsparse body containing only
  non-zero 4 KiB blocks. A 4 GiB sparse disk does not become a 4 GiB file.
- `import` validates the magic, header, SHA-256, gzip data and kwsparse layout
  before touching any existing files, then installs a sparse image and
  metadata atomically. It refuses to overwrite an existing storage unless
  `--force` is passed (`--name` imports under another name); a failed forced
  import leaves the existing storage intact. All failures are `E_STORAGE`.
- The same operations are available from `@nocket/node/runtime`:
  `listStorages()`, `removeStorage(name)`, `exportStorage(name, file)` and
  `importStorage(file, { name?, force? })`; each accepts `{ cacheDir }`.
- `.nocket` archives are compatible with `@nocket/web`'s `exportStorage()` and
  `importStorage()` helpers, so a storage can be moved between a browser and
  Node.

```ts
const vm = await Machine.boot({ template: "@nocket/alpine", storage: { name: "work" } });
try {
	await vm.exec("sudo apk add --no-cache python3");
	await vm.exec("sh", ["-c", "echo note > /home/user/note.txt"]);
} finally {
	await vm.stop();
}

const resumed = await Machine.boot({ storage: { name: "work" } });
try {
	console.log((await resumed.exec("cat /home/user/note.txt")).stdout); // "note\n"
} finally {
	await resumed.stop();
}
```

## Snapshots (paused RAM state, same machine configuration)

`vm.snapshot()` saves CPU/memory/device state and **stops** the machine at a
consistent point. `vm.restore(snapshotOrBytes)` stops any running machine and
resumes the saved state. Use snapshots for checkpoints inside a session, or
when you control the exact restore environment.

Restrictions that matter for persistence:

- A restore requires the same engine build, device set, CPU count and mount
  paths. A snapshot taken with 2 CPUs cannot be restored with 1 CPU; a missing
  mount path is rejected (`E_SNAPSHOT`).
- **Storage disks are not copied into a snapshot.** A snapshot of a machine
  with a persistent data disk is only restorable while that disk has not been
  written since the snapshot; if it changed, the engine refuses and Nocket
  surfaces `E_SNAPSHOT`.
- Restoring reacquires the storage lock (another holder gets `E_STORAGE`) and
  revalidates the disk.
- Snapshot bytes from an older engine build are not portable across engine
  upgrades; treat them as tied to the pinned engine (`vm.info.engine`).
- In-memory-only disks (`{ kind: "file", snapshot: true }`) cannot be
  snapshotted at all (`E_SNAPSHOT`).

```ts
const vm = await Machine.boot({ memoryMiB: 1024 });
const snap = await vm.snapshot(); // vm.state is now "stopped"
await vm.restore(snap); // vm.state is "running" again
```

## What to back up

On Node.js (browser storages are origin-scoped and have no files to back up):

| You want to preserve                            | Back up                                                                                                                                         | Notes                                                                                                                                                                                                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent/user workspace machine across restarts | `nocket storage export <name> <file>.nocket` (recommended), or `<cache>/storage/<name>.img` **and** `<cache>/storage/<name>.json` while stopped | Stop the machine first so the disk is consistent; never copy the lock file. Archives are compact, checksummed and portable to `@nocket/web`. Restoring on another host needs the same engine/template, and named storage resumes the stored template. |
| Host files visible in the guest                 | The host folder(s) themselves                                                                                                                   | Mounts are references, not copies. Back them up with your normal host backup.                                                                                                                                                                         |
| A paused execution checkpoint                   | Snapshot bytes plus the machine configuration (template, cpus, memory, mount paths, storage name, engine version, `snapshot.fingerprint`)       | Restorable only with the same Nocket/engine build and configuration; not a long-term archive and not a substitute for workspace/storage backups.                                                                                                      |
| Ephemeral throwaway run                         | Nothing                                                                                                                                         | No disk is created; everything is gone at `stop()`.                                                                                                                                                                                                   |

A custom distro storage (`template: { url }` or `{ path }`) also needs the
image itself backed up alongside its storage files.

## Browser storage (`@nocket/web`)

In the browser a named storage is an engine data disk kept in **IndexedDB**
(default) or **OPFS** (opt-in). Metadata is stored in `localStorage` under
`nocket:storage:<name>`; record version 2 is
`{ version: 2, name, base, template, createdAt, backend, diskName, diskVersion }`
and legacy version 1 records are read as IndexedDB `kwdisk:nocket.<name>-v1`.
New storages/imports use a unique disk generation (`nocket.<name>-v1@<16 hex>`,
database `kwdisk:nocket.<name>-v1@<16 hex>` or OPFS directory
`kwdisk/nocket.<name>-v1@<16 hex>`) so forced imports/replacements can stage a new
disk before switching metadata; legacy and migrated disks keep `nocket.<name>-v1`
so snapshots keep matching disk identity. An exclusive **Web Lock**
(`nocket:storage:<name>`) plus an in-tab set keep two machines or tabs from opening
the same storage at once. The storage semantics match Node:

- The same name rules, `storage: "persist"` base naming (`base`/`alpine`/`custom`),
  resume-without-template behavior and base/template mismatch `E_STORAGE` errors
  apply.
- Metadata is validated on `inspect()`/`open()`: corrupt or invalid metadata,
  metadata whose disk is missing, and a disk without metadata are reported as
  `E_STORAGE` with a hint — never silently recreated. Orphan discovery covers
  IndexedDB databases (legacy and generation names) and OPFS directories under
  `kwdisk/`.
- A new storage's metadata is written only after the kernel booted and the disk was
  initialized and verified; a failed first boot removes the partial IndexedDB
  database or OPFS directory and leaves no metadata. If the engine cannot attach the
  disk (private mode, quota, incompatible data), the boot fails with `E_STORAGE`
  instead of silently falling back to memory.
- **Backends:** `createWebNocket({ storageBackend: "opfs" })` selects OPFS for new
  storages/imports; the default is `"idb"`. Existing storages keep their recorded
  backend. OPFS requires a secure context, browser OPFS support, the Web Worker
  transport and no custom network backend/policy; where unavailable it fails early
  with `E_UNSUPPORTED` and a hint to use IndexedDB. Inline/CSP-blocked/private-like
  contexts keep working on the default IndexedDB backend (WebKit ephemeral contexts
  refuse OPFS like private windows and are covered by tests).
- **Migration (one way, explicit):** `migrateStorage(name, { onProgress })` copies an
  IndexedDB storage into an OPFS disk with the same disk id, uid and write generation,
  checks browser quota (`E_STORAGE` with hint/old storage untouched when insufficient),
  switches metadata atomically, and deletes the old IndexedDB database; snapshots
  taken before migration restore on the OPFS disk. Boot-time migration is available
  behind `createWebNocket({ migrateToOpfs: true, onStorageMigrationProgress })`; it is
  rejected before touching anything for custom-net/inline boots. To move back from
  OPFS, export the storage and import a copy with `backend: "idb"` under a new name.
- Storage is scoped to the **browser origin** and is not shared across browsers,
  profiles or devices. Clearing site data deletes it.
- Browser storage management is exported from `@nocket/web`:
  - `listStorages()` returns statuses `ready`, `in-use`, `corrupt`, `missing-disk`,
    `orphan` plus `backend: "idb" | "opfs"` (for orphans when one artifact type).
  - `removeStorage(name)` deletes every disk artifact for that name — IndexedDB
    databases (legacy and generations) and OPFS directories — plus metadata; refused
    while a Web Lock is held. Removed labels are `kwdisk:<diskId>` for IndexedDB and
    `kwdisk/<diskId>` for OPFS.
  - `exportStorage(name)` returns a `.nocket` archive `Blob` from either backend.
  - `importStorage(archive, { name?, force?, backend? })` accepts
    `Blob | ArrayBuffer | Uint8Array`, validates and decodes the whole archive before
    touching existing storage, stages the new generation in the target backend,
    switches metadata only after the disk is complete, and cleans old artifacts
    best-effort. Failed/corrupt/quota imports leave an existing storage intact and
    remove staging leftovers. There is no snapshot helper for browser storages
    (snapshots are RAM checkpoints of a live machine, not a backup format).
  - `migrateStorage(name, { onProgress? })` returns
    `{ name, from: "idb", to: "opfs", blocks, bytes, diskName, diskVersion, uid, gen }`.
- Archives use the same `NOCKET-STORAGE-BACKUP 1` format as the Node CLI, so
  storages move freely between browser IndexedDB, browser OPFS and Node sparse
  images (covered by cross-runtime parity tests).
- Alpine's root overlay lives under `/data/distros/alpine/` on the same storage
  disk, so files written in the guest and packages installed with `apk` (when a
  network backend is configured) persist across page reloads with the same
  storage name.
- The kernel runs in a dedicated Web Worker by default (inline fallback when blob
  workers are blocked or unavailable; see `packages/web/README.md` for CSP and
  COOP/COEP notes), and attaches the IndexedDB or OPFS disk from the worker. Storage
  probing, Web Locks, metadata, list/remove/export/import, archive codecs and the
  OPFS page-thread codec/migration stay on the page thread. OPFS extent files use
  the pinned engine's `KWOPFSH1` header format and are validated against
  `dataDiskInfo`/kernel boots in Chrome, Firefox and WebKit.
