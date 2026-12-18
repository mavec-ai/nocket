---

"@nocket/core": patch
"@nocket/node": patch
"@nocket/cli": patch
"@nocket/web": patch
---

Add deterministic host-mount synchronization (`Machine.syncMounts()`), bound `exec()` output with `ExecOptions.maxOutputBytes`, expose per-instance Node runtimes via `createNode({ cacheDir })`, report `mounts` and `supports` in `Machine.info`, add CLI `--allow`/`--deny` network-policy flags, and document sandbox, persistence, and network recipes.
