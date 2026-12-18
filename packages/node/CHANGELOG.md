# @nocket/node

## 0.4.0

### Minor Changes

- 72578e4: Add `@nocket/mcp`, a stdio MCP sandbox server for AI agents (`nocket-mcp`) with safe-by-default config, serialized tools (`sandbox_status`, `sandbox_boot`, `sandbox_stop`, `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`), idle auto-stop and clean shutdown. Add persistent-storage management and portable `.nocket` backup archives: `nocket storage list|remove|export|import` (plus `listStorages`, `removeStorage`, `exportStorage`, `importStorage` from `@nocket/node/runtime` and `@nocket/web`), using a versioned sparse kwsparse+SHA-256 archive shared by Node and the browser. Research worker-hosted kernels and OPFS storage in `docs/research/2026-12-19-browser-worker-opfs.md`.

### Patch Changes

- Updated dependencies [72578e4]
  - @nocket/core@0.4.0

## 0.3.0

### Patch Changes

- @nocket/core@0.3.0

## 0.2.1

### Patch Changes

- 56b7d22: Add deterministic host-mount synchronization (`Machine.syncMounts()`), bound `exec()` output with `ExecOptions.maxOutputBytes`, expose per-instance Node runtimes via `createNode({ cacheDir })`, report `mounts` and `supports` in `Machine.info`, add CLI `--allow`/`--deny` network-policy flags, and document sandbox, persistence, and network recipes.
- Updated dependencies [56b7d22]
  - @nocket/core@0.2.1
