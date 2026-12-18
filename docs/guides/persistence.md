# Persistence, storage, and snapshots

Nocket has two different persistence mechanisms. They solve different problems
and should not be confused.

## Named storage (a disk that survives stop/start)

A storage is a sparse 4 GiB ext4 data disk created from the engine bundle. It
lives under `<cache>/storage/` (`NOCKET_CACHE_DIR`, else
`$XDG_CACHE_HOME/nocket`, else `~/.cache/nocket`):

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

| You want to preserve                            | Back up                                                                                                                                   | Notes                                                                                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent/user workspace machine across restarts | `<cache>/storage/<name>.img` **and** `<cache>/storage/<name>.json`                                                                        | Stop the machine first so the disk is consistent. Keep them together; never copy the lock file. Restoring on another host needs the same engine/template, and named storage resumes the stored template. |
| Host files visible in the guest                 | The host folder(s) themselves                                                                                                             | Mounts are references, not copies. Back them up with your normal host backup.                                                                                                                            |
| A paused execution checkpoint                   | Snapshot bytes plus the machine configuration (template, cpus, memory, mount paths, storage name, engine version, `snapshot.fingerprint`) | Restorable only with the same Nocket/engine build and configuration; not a long-term archive and not a substitute for workspace/storage backups.                                                         |
| Ephemeral throwaway run                         | Nothing                                                                                                                                   | No disk is created; everything is gone at `stop()`.                                                                                                                                                      |

A custom distro storage (`template: { url }` or `{ path }`) also needs the
image itself backed up alongside its storage files.
