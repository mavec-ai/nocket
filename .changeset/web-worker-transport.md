---
"@nocket/core": minor
"@nocket/node": minor
"@nocket/web": minor
"@nocket/cli": minor
"@nocket/mcp": minor
---

`@nocket/web`: run kernels in a dedicated Web Worker by default (`transport: "auto"`) with an inline page-thread fallback when blob workers are blocked by CSP or unavailable. Add `createWebNocket({ transport })` for explicit `"worker"`/`"inline"` selection, reject explicit worker failures with actionable CSP/inline hints, keep IndexedDB storage and `.nocket` archives page-managed and compatible with Node, run custom `NetBackend`/policy closures inline, and document/test CSP `worker-src blob:` plus optional COOP/COEP shared transport and multi-CPU support in Chrome, Firefox and WebKit. OPFS storage remains Phase C (not in this release).
