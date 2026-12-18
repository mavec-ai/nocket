# Running untrusted or agent commands in a sandbox

A sandboxed command runner gives another program (an agent, CI job, plugin, or
user script) shell access inside a guest while keeping the host's files and
network at arm's length. This recipe shows the Nocket defaults to use.

## Boot with explicit network boundaries

On Node, `net: "auto"` (the default) gives the guest real host sockets. A
sandbox should choose explicitly:

```ts
import { Machine, nodeFs } from "@nocket/node";

const vm = await Machine.boot({
	template: "@nocket/alpine",
	storage: { name: "agent-1" }, // or "ephemeral" for throwaway tasks
	mounts: { "/work": nodeFs("/srv/agents/agent-1/workspace") },
	net: "auto",
	// Fail-closed allow list: everything else is refused. When a TLS SNI or
	// HTTP Host matches, the connection is bound to that host name.
	policy: { allow: ["registry.npmjs.org", "*.npmjs.org"] },
});
```

- Need no network at all? Use `net: "off"`. The guest has no network device.
- `allow` is an enforceable egress allow list (everything unmatched is
  refused). A `deny`-only rule filters names visible in DNS, SNI and HTTP Host,
  but is **not** a complete egress boundary — a guest can still connect to an
  unlisted IP directly. Use `allow` when you need enforcement.
- User-supplied `NetBackend`s and function policies are also supported; see
  [`network-policy.md`](./network-policy.md).
- On the CLI: `nocket run --no-net "…"` or
  `nocket run --allow registry.npmjs.org --allow '*.npmjs.org' "…"`.

## Give each agent its own state

A persistent storage disk names one machine's state and is locked while a
machine has it open:

```ts
const vm = await Machine.boot({
	template: "@nocket/alpine",
	storage: { name: "agent-1" },
});
// ... use vm ...
await vm.stop(); // releases the storage lock
```

- Storage names are 1–64 characters of letters, digits, `.`, `_` or `-`
  (UUIDs work). Two machines cannot open the same storage at once: the second
  gets `E_STORAGE` "in use by process N".
- A named storage remembers its template: `Machine.boot({ storage: { name:
  "agent-1" } })` without `template` resumes the stored base.
- Keep **one shared cache directory** for engine/distro artifacts and use
  storage names (or ephemeral machines) to separate agents. If two runtimes
  really need different cache directories, create them explicitly:

  ```ts
  import { createNode } from "@nocket/node";

  const { Machine: TenantMachine } = createNode({ cacheDir: "/var/lib/nocket/agent-1" });
  ```

- Ephemeral (`storage: "ephemeral"`, the default) leaves no disk behind and is
  the safest default for one-off, untrusted commands.
- Backups: see [`persistence.md`](./persistence.md). Snapshots are not a
  backup format.

## Make host workspace writes visible

Host file systems are mounted over 9p, and the guest caches names and
attributes for up to one second. If your host writes a file into a mounted
folder and the guest must see it **now**, call `syncMounts()` first:

```ts
import { writeFile } from "node:fs/promises";

await writeFile("/srv/agents/agent-1/workspace/task.md", prompt);
await vm.syncMounts(); // drop guest file caches; new opens see the new content
const result = await vm.exec("cat /work/task.md");
```

`syncMounts()` runs as the guest's default user with a passwordless-sudo
fallback (it drops Linux page/dentry/inode caches). It works on `@nocket/base`
and `@nocket/alpine`; a custom distro without root or passwordless sudo gets
`E_UNSUPPORTED`. Open file descriptors and already-running programs keep their
state — call it between host writes and launching a new command. `vm.fs.write()`
also writes to the host side of a mount; call `syncMounts()` after it if the
guest previously read that path.

## Bound output, time, and input

`exec()` captures stdout and stderr in memory. By default each stream is capped
at 64 MiB by the engine; set a smaller explicit limit for untrusted commands:

```ts
try {
	const result = await vm.exec("sh", ["-c", command], {
		timeout: 30_000, // E_TIMEOUT; the program is killed
		maxOutputBytes: 256 * 1024, // 256 KiB per stream
		signal: abortController.signal, // E_ABORTED
	});
	if (result.exitCode !== 0) {
		// Non-zero exits are results, not exceptions.
	}
} catch (error) {
	// MachineError with a stable code and hint (E_TIMEOUT, E_ABORTED, E_IO, …).
}
```

If either stream exceeds `maxOutputBytes`, the program is killed with `SIGKILL`
and `exec()` rejects with `E_IO` (hint names the limit and `spawn()`). The
machine stays running and reusable. When you need partial output from noisy
commands, use `spawn()` and read/cancel its stdout and stderr streams with your
own byte cap and `process.kill()`; remember to read both streams (or cancel the
one you do not want) so the guest does not block on backpressure.

## Clean up reliably

Always `stop()` in a `finally` block:

```ts
const vm = await Machine.boot({ template: "@nocket/alpine", net: "off" });
try {
	await runAgent(vm);
} finally {
	await vm.stop(); // graceful poweroff, releases storage locks and endpoints
}
```

`stop()` is idempotent and releases the storage lease; `reset()` keeps named
storage and host mounts while discarding in-memory changes.

## MCP server (`@nocket/mcp`)

For an MCP client (Claude Desktop, Cursor, Codex, any host), `@nocket/mcp`
wraps the same sandbox defaults in a stdio server: `sandbox_status`,
`sandbox_boot`, `sandbox_stop`, `sandbox_exec`, `sandbox_read_file` and
`sandbox_write_file`.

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

- **Safe defaults:** `@nocket/alpine`, ephemeral storage, network **off**, no
  host mounts, one lazy machine, serialized tool calls, 2 minute default exec
  timeout, 1 MiB output cap per stream, 15 minute idle auto-stop, and clean
  shutdown on stdin EOF/SIGINT/SIGTERM that stops the machine and releases its
  storage lock.
- **Human-like guest:** the agent can delete/create files, run scripts, start
  processes and `sudo apk add` packages inside the guest. Guest deletions can
  only touch host files through an explicit `--mount <guest>=<host>` (mounts are
  read-write; mount only what the agent may modify).
- **Opt-ins:** `--storage <name>` for persistent `/data`, `/home/user` and
  installed packages (one holder at a time); `--allow`/`--deny`/`--net on` for
  egress; `--template @nocket/base` for an offline base shell; `--mount` for a
  host workspace. `nocket template install @nocket/alpine` pre-installs the
  Alpine image for offline/fast first boot.
- **Backups:** use `nocket storage export <name>` / `import` (or
  `list`/`remove`) on the same cache directory (`--cache-dir` or
  `NOCKET_CACHE_DIR`). See [`persistence.md`](./persistence.md).

See [`packages/mcp/README.md`](../../packages/mcp/README.md) for the tool and
option reference.
