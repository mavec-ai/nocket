# @nocket/mcp

[![CI](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml/badge.svg)](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml)
[![npm @nocket/mcp](https://img.shields.io/npm/v/@nocket/mcp)](https://www.npmjs.com/package/@nocket/mcp)

**Nocket MCP server: a portable Linux sandbox for AI agents over stdio.**

`nocket-mcp` gives an MCP client (Claude Desktop, Cursor, Codex, any MCP host)
one lazy Linux machine in WebAssembly with tools to run shell commands, read
and write files, and install packages — isolated from the host, with safe
defaults and explicit opt-ins for network, persistent storage and host mounts.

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

Pre-install the Alpine image once for offline/fast first boot:

```sh
nocket template install @nocket/alpine
```

Requires Node.js >= 24.20 with WebAssembly JSPI (the MCP server runs on Node;
the sandbox itself is the same unkernel engine as `@nocket/node`).

## Tools

| Tool                 | What it does                                                                                                                                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox_status`     | Reports config, machine state and `Machine.info`; never boots the machine and does not reset the idle timer.                                                                                                                                                                                        |
| `sandbox_boot`       | Boots the machine (other tools boot it lazily too).                                                                                                                                                                                                                                                 |
| `sandbox_stop`       | Stops the machine gracefully, flushes disks and releases its named-storage lock.                                                                                                                                                                                                                    |
| `sandbox_exec`       | Runs a shell command (`sh -lc <command>`) inside the guest. Inputs: `command`, optional `cwd`, `timeoutMs`, `maxOutputBytes`, `stdin`. Non-zero exits return stdout/stderr and `[exit N · ms]` as a normal result; Nocket failures (timeout, output limit, boot) are tool errors (`isError: true`). |
| `sandbox_read_file`  | Reads a UTF-8 text file (relative paths resolve against `/work`), bounded by `maxOutputBytes`; use `sandbox_exec` with `head -c`/`tail -c` for large files.                                                                                                                                         |
| `sandbox_write_file` | Writes UTF-8 text to a file (relative paths resolve against `/work`), creating parent directories. Paths are passed as positional arguments and content through stdin, so shell metacharacters stay literal.                                                                                        |

All tool calls are serialized on one machine. The machine starts lazily on
the first tool that needs it and is stopped automatically after
`--idle-timeout` seconds without activity (default 900; `0` disables). Closing
the MCP connection (stdin EOF) or SIGINT/SIGTERM stops the machine and releases
its storage lock.

## What the agent can do ("human-like" guest, bounded host)

Inside the guest the agent has a normal Linux userland: create/delete files
(`rm -rf` in the guest only touches the guest), run scripts (`sh`, `python3`,
`node` after installing them), start/stop processes, and install Alpine
packages with `sudo apk add` when network egress allows the Alpine mirrors.
`/etc/kw-apk-enable` adds Alpine's community repository (npm, ffmpeg, …).

By default the guest cannot reach the host filesystem, host environment or
host network. Those are explicit options:

- **Network (`--net`, `--allow`, `--deny`)**: default **off**. `--allow <host>`
  (repeatable) is a fail-closed allow list and implies `--net on`; `--deny`
  wins over allow; `--net on` without rules allows all host egress. A
  deny-only list filters names visible to DNS/SNI/Host but is not a complete
  egress boundary (see the repository's network-policy guide).
- **Storage (`--storage <name>`)**: default `ephemeral` (discarded at stop).
  A named storage persists `/data`, `/home/user` and the Alpine root overlay
  (installed packages) across stops/restarts, and is locked so only one
  machine/process holds it at a time (`E_STORAGE` if in use). Use a different
  name per project/agent. Remove or back up storages with `nocket storage`.
- **Host mounts (`--mount <guest>=<host>`)**: default none; `/work` is an empty
  in-memory filesystem. A mount is **read-write**: files the agent deletes or
  changes under that guest path change on the host. Only mount directories the
  agent is allowed to modify.

## Options

| Option                         | Default                                 | Meaning                                                                                                      |
| ------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `-t, --template <name>`        | `@nocket/alpine`                        | `@nocket/alpine` (alias `alpine`) or `@nocket/base` (alias `base`). Alpine adds `apk` and a distro userland. |
| `--storage <name>`             | `ephemeral`                             | Named persistent storage (1–64 letters, digits, `.`, `_`, `-`) or `ephemeral`.                               |
| `--memory <MiB>`               | `1024`                                  | Guest memory, 64–65536.                                                                                      |
| `--cpus <n>`                   | `1`                                     | Guest CPUs, 1–16.                                                                                            |
| `--net <off\|on>`              | `off`                                   | Guest network egress.                                                                                        |
| `--allow <host>`               | —                                       | Allowed host pattern (repeatable, implies `--net on`).                                                       |
| `--deny <host>`                | —                                       | Denied host pattern (repeatable, wins over allow).                                                           |
| `--mount <guest>=<host>`       | —                                       | Mount a host directory read-write in the guest (repeatable).                                                 |
| `--cache-dir <dir>`            | `NOCKET_CACHE_DIR` or `~/.cache/nocket` | Nocket cache (distro image, named storages).                                                                 |
| `--idle-timeout <seconds>`     | `900`                                   | Auto-stop an idle machine (`0` disables).                                                                    |
| `--exec-timeout <seconds>`     | `120`                                   | Default timeout for exec/file operations.                                                                    |
| `--max-exec-timeout <seconds>` | `600` (or exec timeout if larger)       | Maximum `timeoutMs` a tool call may request.                                                                 |
| `--max-output-bytes <bytes>`   | `1048576`                               | Per-stream stdout/stderr cap for exec and file reads.                                                        |
| `-h, --help` / `-v, --version` | —                                       | Help / version.                                                                                              |

## Example: install packages in a persistent Alpine sandbox

```json
{
	"mcpServers": {
		"nocket": {
			"command": "npx",
			"args": [
				"-y",
				"@nocket/mcp",
				"--template",
				"@nocket/alpine",
				"--storage",
				"project-a",
				"--allow",
				"dl-cdn.alpinelinux.org",
				"--mount",
				"/workspace=/home/me/project-a"
			]
		}
	}
}
```

The agent can then run `sudo apk add --no-cache python3`, edit files under
`/workspace`, and keep both the installed packages and `/home/user` files
across MCP server restarts (with `--storage project-a`). Without `--mount`,
the workspace stays inside the guest only.

## Development / library use

The `@nocket/mcp` package also exports `createNocketMcpServer(config)` and
`parseMcpArgs(argv)` if you want to construct the server in-process or embed
its configuration parser.

```sh
bun run build
node packages/mcp/dist/cli.mjs --help
```

Tests spawn real stdio MCP servers and use `@modelcontextprotocol/client` to
exercise the tools against real Nocket machines (`test/config.test.ts` and
`test/mcp.test.ts`).

Full documentation: https://github.com/mavec-ai/nocket

License: MIT. The bundled engine (`unkernel`) and Alpine image are GPL-2.0 with
a source offer in `THIRD-PARTY.md`.
