# @vmly/core

The universal vmly core: a portable Linux machine in WebAssembly.

`@vmly/core` contains the platform-neutral `Machine` implementation, the error
model, template recipes, network policy, the host filesystem API and the
runtime adapter contract. It depends only on the pinned `unkernel` engine SDK.

Use a platform package instead of this one directly:

- `vmly` — Node SDK and CLI
- `@vmly/web` — browser bundle

```ts
import { createVmly } from "@vmly/core";
const { Machine } = createVmly(runtime);
```

Full documentation: https://github.com/mavec-ai/vmly

License: MIT. The engine it drives (`unkernel`) is `MIT AND GPL-2.0-only`; see
the repository's `THIRD-PARTY.md` for the source offer.
