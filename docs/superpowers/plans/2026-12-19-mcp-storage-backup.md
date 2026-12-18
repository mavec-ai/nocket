# MCP sandbox server + storage management/backup Implementation Plan

**Goal:** make Nocket immediately useful as an agent sandbox through a stdio MCP server (`@nocket/mcp`), finish the persistent-storage lifecycle with list/remove/export/import (Node CLI + browser helpers), and research the browser worker/OPFS next step.

**Architecture:** `@nocket/mcp` is a separate workspace package on top of `@nocket/node` (MCP SDK v2 `@modelcontextprotocol/server` + zod v4, stdio transport, lazy single machine, serialized tool calls, safe-by-default config). Storage management lives in `@nocket/node/runtime` (shared lock/metadata code) and uses a versioned sparse archive format (`NOCKET-STORAGE-BACKUP 1`: magic line + JSON header + gzipped kwsparse body with SHA-256) defined in `@nocket/core` so Node and the browser produce compatible backups. `@nocket/web` exposes list/remove/export/import helpers over IndexedDB + localStorage + Web Locks. OPFS/WorkerKernel is researched only.

**Spec:** this plan + the 2026-12-19 discussion (MCP sandbox + storage backup), `docs/guides/agent-sandbox.md`, `docs/guides/persistence.md`.

## Global Constraints

- Repo/product text in English; chat replies Indonesian.
- No new dependency in existing packages except `@nocket/mcp`'s MCP SDK v2 (`@modelcontextprotocol/server@2.6.0`), zod 4, and `@modelcontextprotocol/client@2.6.0` for tests.
- MCP defaults are safe: network off, ephemeral storage, no host mounts; `--net on`, `--allow`, `--storage`, `--mount` are explicit opt-ins.
- All tools serialize on one machine; shutdown/SIGINT/SIGTERM/stdin close stops the machine and releases storage.
- Backup import validates magic, header, checksum, kwsparse layout and target conflicts before replacing anything; `--force` is explicit.
- No warnings/errors; every suite runs in CI (Node unit, VM, browser Chrome/Firefox/WebKit, integration).

## Review Focus

- MCP tool call with shell metacharacters must quote safely for `write_file`/`read_file` paths and pass content via stdin; command output bounded by timeout/maxOutputBytes; non-zero exit is a result, not a crash.
- MCP concurrent calls and stop during inflight call; idle timeout auto-stop; server crash/EOF cleanup.
- Storage export is refused while a live lock exists; remove/import with corrupt/orphan/missing files; force import failure leaves existing storage intact.
- Archive round-trip preserves all non-zero 4 KiB blocks, sparse size, metadata; corrupt/truncated/checksum-mismatch/wrong-size archives fail cleanly with no leftovers.
- Browser storage helpers vs Machine lock interop (same-tab and cross-tab), failed import leaves no metadata/DB.

---

### Task 1: Storage archive contract in core

- Create `packages/core/src/storage-archive.ts` + tests: header type, magic, encode/parse/validate metadata and disk descriptor (`kwsparse+gzip`, 4096 blocks, size bounds, sha256 hex), errors `E_STORAGE`.
- Export from `@nocket/core`.

### Task 2: Node storage management + backup

- Split storage internals out of `packages/node/src/runtime.ts` into `packages/node/src/storage.ts` and `packages/node/src/storage-archive.ts` without behavior changes.
- Add `list`, `remove`, `exportArchive`, `importArchive` and export wrappers from `@nocket/node/runtime`: `listStorages`, `removeStorage`, `exportStorage`, `importStorage`.
- Sparse kwsparse streaming export/import (two-pass block scan, sparse writes, gzip, SHA-256, atomic temps, lock checks, force rollback).
- CLI `nocket storage list|remove|export|import` with `--json`, `--name`, `--force`; help text and tests (unit + VM + real files).

### Task 3: Browser storage helpers + archive parity

- `packages/web/src/storage-archive.ts` (Web Crypto + CompressionStream/DecompressionStream + `IdbStore`/`readKwsparse`), management methods on the web storage controller: `listStorages`, `removeStorage`, `exportStorage`, `importStorage` exported from `@nocket/web`.
- Browser tests: list/remove/export/import, lock conflicts, corrupt/orphan cleanup, checksum/format failures, metadata/DB cleanup, archive magic/hash, cross-runtime parity fixture check.

### Task 4: `@nocket/mcp` package

- Workspace package `packages/mcp` (`@nocket/mcp`, bin `nocket-mcp`) with MCP SDK v2 stdio server, config parser (flags + env), tools: `sandbox_status`, `sandbox_boot`, `sandbox_stop`, `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`.
- Safe defaults, lazy boot, serial queue, timeout/output caps, idle auto-stop, clean shutdown, typed error results.
- Tests: config unit tests; MCP client stdio tests against real VM (base + persistent storage + locks + write/read/delete/scripts + mount + idle/shutdown); Alpine test when local image cache available; help/version/exit codes.

### Task 5: Research worker + OPFS

- `docs/research/2026-12-19-browser-worker-opfs.md`: inspect `WorkerKernel`/`WorkerOption`, OPFS disk APIs, transfer/transport/DOM constraints, compare phased options, risks, recommendation.

### Task 6: Docs, changeset, verification, release prep

- Update READMEs, guides (agent-sandbox, persistence, network-policy), design spec; add `@nocket/mcp` to fixed Changesets group + minor changeset; verify `changeset status`.
- Run lint, typecheck, build, unit, VM, browser (`NOCKET_BROWSER=all`), demo, integration; PR + CI; deploy updated demo only if needed; report npm setup needed for new package.
