# Nocket

**A portable Linux machine in WebAssembly — Node SDK and CLI.**

```ts
import { Machine } from "nocket";

const vm = await Machine.boot({ template: "@nocket/alpine" }); // or the alias "alpine"
await vm.exec("/etc/kw-apk-enable && sudo apk add --no-cache python3 nodejs npm");
const { stdout } = await vm.exec("python3 -c 'print(6 * 7)'"); // "42\n"
const snap = await vm.snapshot();
await vm.restore(snap);
await vm.stop();
```

```sh
npx nocket                                              # base shell (Ctrl-] quits)
npx nocket template install @nocket/alpine                # download the alpine image
npx nocket --template alpine --storage work             # persistent Alpine machine
npx nocket run --template alpine "cat /etc/os-release | head -1"
npx nocket run --json "echo hi"                         # {"stdout":"hi\n","stderr":"","exitCode":0,"signal":null}
```

Requires Node.js >= 24.20 (WebAssembly JSPI). There are two official templates:
`@nocket/base` (alias `base`, built in) and `@nocket/alpine` (alias `alpine`,
Alpine Linux 3.24 with apk). Install packages inside the machine:
`/etc/kw-apk-enable` adds the community repository (npm, ffmpeg, …), then
`sudo apk add …` (python3, nodejs, npm, ffmpeg, …).

Named storage (`--storage <name>` or `storage: { name }`) is a persistent data
disk owned by one template base, with metadata and an exclusive lock; without a
template it resumes the stored template.

Full documentation: https://github.com/mavec-ai/nocket

License: MIT. The bundled engine (`unkernel`) and Alpine image are GPL-2.0 with
a source offer in `THIRD-PARTY.md`.
