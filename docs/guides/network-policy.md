# Network and egress policy

## Defaults

- **Node:** `net: "auto"` uses the host's real sockets (TCP, UDP, DNS,
  half-close). A machine booted with no `net` option has full host egress.
- **Web:** `net: "auto"` means no network (there are no host sockets). Pass a
  `NetBackend` (for example `wispBackend("wss://…")` from `@nocket/web`) to give
  the guest a network — without one, `apk add` inside browser Alpine cannot reach
  a repository. Policy rules apply to that backend like on Node. Custom
  `NetBackend`/policy closures run on the inline page-thread transport (auto
  selects inline automatically for them); `createWebNocket({ transport: "worker" })`
  rejects them with `E_UNSUPPORTED` because function backends cannot cross into a
  worker. The default network-off browser machines run in the worker. OPFS storages
  also require the worker transport, so custom network backends/policies cannot use
  an OPFS storage; use the default IndexedDB backend for network-enabled browser
  machines (and export/import a copy with `backend: "idb"` if a storage is already
  on OPFS).
- `net: "off"` boots without a network device at all.
- `net: <NetBackend>` uses your own backend. A user backend passed to
  `Machine.boot` is wrapped per kernel in a managed facade: the engine closing
  the kernel's network tears down connections opened through the facade without
  closing your backend, so `restore()` and `reset()` keep working with it.

## `policy`: allow/deny rules

```ts
const vm = await Machine.boot({
	net: "auto",
	policy: {
		allow: ["example.com", "*.example.org", "203.0.113.10"],
		deny: ["telemetry.example.com"],
	},
});
```

- Rules are exact hostnames/IPs or `*.suffix` wildcards; `*.example.com`
  matches subdomains only (`api.example.com`), never `example.com` or
  `evil-example.com`.
- **Deny wins** over allow.
- **When `allow` is present, everything unmatched is refused (fail closed).**
  Matching checks the sniffed TLS SNI / HTTP `Host`, then the last DNS name
  resolved for the destination, then the destination IP.
- When the allow match is on the sniffed name, Nocket returns `{ host: name }`
  to the engine's `policyBackend`, so the inner backend connects to the
  authorized host name instead of the guest-chosen IP. Forging an allowed
  SNI/`Host` cannot tunnel to another IP. Matches on a resolved DNS name or an
  explicit IP are already tied to the destination the backend resolved or was
  given.
- A **`deny`-only** rule filters names visible in DNS, SNI and HTTP `Host`; it
  is not a complete egress boundary because a guest can still connect directly
  to an unlisted IP. Use `allow` when you need enforcement.
- Invalid rules (unknown fields, bad patterns, non-arrays) are rejected with
  `E_OPTION`.
- A function policy `(info) => boolean | { host?, port? }` is passed through as
  the engine's `NetPolicy`.

## CLI flags

```sh
nocket run --no-net "uname -a"                                # no network device
nocket run --allow example.com --allow '*.example.org' "wget -qO- https://example.com"
nocket run --deny telemetry.example.com "…"                  # deny-only rule
```

`--allow <host>` and `--deny <host>` are repeatable. They cannot be combined
with `--no-net` (use one or the other). `--allow` is a fail-closed allow list.

The `@nocket/mcp` server uses the same options with safe defaults: network is
**off** unless `--net on`, `--allow` or `--deny` is passed (`--allow`/`--deny`
imply `--net on`; `--net off` cannot be combined with them). For example:
`npx -y @nocket/mcp --storage work --allow dl-cdn.alpinelinux.org`.

## Reaching host servers

Guests do not dial host loopback directly. Use `vm.expose(port)` to publish a
guest TCP port:

- **Node:** opens a real loopback server on `127.0.0.1:<ephemeral>` and exposes
  `url` plus `fetch(path, init)`. Connections proxy to the guest's
  `127.0.0.1:<port>` over vsock with backpressure.
- **Web:** no host sockets; `endpoint.url` is `undefined` and
  `endpoint.fetch(path, init)` talks HTTP to the guest over vsock.

Endpoints are closed on `stop()`, `reset()`, and `restore()`.
