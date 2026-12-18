# Third-party notices

Nocket's own source code is MIT-licensed (see `LICENSE`). nocket embeds and
distributes third-party components with their own licenses:

## unkernel

- npm: `unkernel` (pinned in `packages/core/package.json`), `0.3.0-261211-8c60aa6`
- Source: https://github.com/pithings/unkernel (tag/release matching the package version)
- License: `MIT AND GPL-2.0-only`
  - JavaScript SDK and page (`js/`, `web/`): MIT — see unkernel's `LICENSE-MIT`
  - Kernel patches, kwemu emulator, and the engine bundle (`unkernel.wasm`): GPL-2.0
    — see unkernel's `LICENSE`
- The npm package ships `unkernel.wasm` (a Linux kernel built from source by the
  unkernel project) together with its base initramfs, which includes Alpine's static
  busybox (GPL-2.0) and unkernel's guest tools. The `@nocket/web` package redistributes
  `unkernel.wasm` from that package.

**GPL source offer:** the complete corresponding source of the engine is available at
https://github.com/pithings/unkernel (release `v0.3.0-261211-8c60aa6`). unkernel's
`./setup.sh` rebuilds `unkernel.wasm` from its patches, Linux 7.3 and LLVM 22. If Nocket
later patches the engine, the patched source is published in the `mavec-ai` organization
alongside the release that ships it.

## MCP server dependencies

`@nocket/mcp` uses `@modelcontextprotocol/server` and, for its tests,
`@modelcontextprotocol/client` (Apache-2.0, https://github.com/modelcontextprotocol/typescript-sdk)
and `zod` (MIT, https://github.com/colinhacks/zod). They are installed as npm
dependencies and are not bundled into Nocket's own source.

## Alpine Linux

Distro images (`alpine.erofs`, downloaded on demand by `fetchDistro("alpine")` on Node)
are built by the unkernel project from Alpine Linux 3.24 packages and carry their
licenses (GPL-2.0 and others). Source packages are available from
https://alpinelinux.org and https://git.alpinelinux.org.

The repository also carries an unmodified copy of the engine release's Alpine image at
`distros/alpine-0.3.0-261211-8c60aa6.erofs` (SHA-256
`562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc`). The `@nocket/web`
package redistributes it as `dist/alpine.erofs` so browsers can boot `@nocket/alpine`
from the same origin as the bundle. It is built from the same Alpine Linux 3.24
packages (and their licenses) by unkernel's distro build (`guest/build.sh distro`,
described in its README's "Adding a distro" section at
https://github.com/pithings/unkernel); the unmodified build output, packages and
licenses are those of the unkernel release `v0.3.0-261211-8c60aa6` (see the GPL source
offer above and https://alpinelinux.org).
