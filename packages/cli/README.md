# vmly

**A portable Linux machine in WebAssembly — Node SDK and CLI.**

```ts
import { Machine } from "vmly";

const vm = await Machine.boot({ template: "python-node" });
const { stdout } = await vm.exec("python3 -c 'print(6 * 7)'"); // "42\n"
const snap = await vm.snapshot();
await vm.restore(snap);
await vm.stop();
```

```sh
npx vmly                                 # interactive Linux shell (Ctrl-] quits)
npx vmly run "uname -a"                  # one command, exit code propagated
npx vmly run --json "echo hi"            # {"stdout":"hi\n","stderr":"","exitCode":0,"signal":null}
npx vmly --template python-node --storage work
```

Requires Node.js >= 24.20 (WebAssembly JSPI). Templates: `base`, `alpine`,
`python-node` (python3, nodejs, npm), `ffmpeg`. Recipe templates install once
(ephemeral snapshot cache or persistent data disk) and are cached afterwards.

Full documentation: https://github.com/mavec-ai/vmly

License: MIT. The bundled engine (`unkernel`) and Alpine image are GPL-2.0 with
a source offer in `THIRD-PARTY.md`.
