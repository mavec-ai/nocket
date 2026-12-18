# @nocket/core

[![CI](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml/badge.svg)](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml)
[![npm @nocket/core](https://img.shields.io/npm/v/@nocket/core)](https://www.npmjs.com/package/@nocket/core)

The universal Nocket core: a portable Linux machine in WebAssembly.

`@nocket/core` contains the platform-neutral `Machine` implementation, the error
model, the two official templates (`@nocket/base`, `@nocket/alpine`), network
policy, the host filesystem API, the storage contract and the runtime adapter
contract. It depends only on the pinned `unkernel` engine SDK.

Use a platform package instead of this one directly:

- `@nocket/node` — Node SDK and runtime
- `@nocket/cli` — the `nocket` command line (built on `@nocket/node`)
- `@nocket/web` — browser SDK and bundle

```ts
import { createNocket } from "@nocket/core";
const { Machine } = createNocket(runtime);
```

Full documentation: https://github.com/mavec-ai/nocket

License: MIT. The engine it drives (`unkernel`) is `MIT AND GPL-2.0-only`; see
the repository's `THIRD-PARTY.md` for the source offer.
