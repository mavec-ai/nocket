# @nocket/mcp

## 0.4.0

### Minor Changes

- 72578e4: Add `@nocket/mcp`, a stdio MCP sandbox server for AI agents (`nocket-mcp`) with safe-by-default config, serialized tools (`sandbox_status`, `sandbox_boot`, `sandbox_stop`, `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`), idle auto-stop and clean shutdown. Add persistent-storage management and portable `.nocket` backup archives: `nocket storage list|remove|export|import` (plus `listStorages`, `removeStorage`, `exportStorage`, `importStorage` from `@nocket/node/runtime` and `@nocket/web`), using a versioned sparse kwsparse+SHA-256 archive shared by Node and the browser. Research worker-hosted kernels and OPFS storage in `docs/research/2026-12-19-browser-worker-opfs.md`.

### Patch Changes

- Updated dependencies [72578e4]
  - @nocket/node@0.4.0
