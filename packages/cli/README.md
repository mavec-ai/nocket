# @nocket/cli

[![CI](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml/badge.svg)](https://github.com/mavec-ai/nocket/actions/workflows/ci.yml)
[![npm @nocket/cli](https://img.shields.io/npm/v/@nocket/cli)](https://www.npmjs.com/package/@nocket/cli)

**The Nocket command line: a portable Linux machine in WebAssembly from your terminal.**

```sh
npm install -g @nocket/cli                            # or run it with npx
nocket                                                # base shell (Ctrl-] quits)
nocket template install @nocket/alpine                # download the alpine image
nocket --template alpine --storage work               # persistent Alpine machine
nocket run --template alpine "cat /etc/os-release | head -1"
nocket run --json "echo hi"                           # {"stdout":"hi\n","stderr":"","exitCode":0,"signal":null}
```

You can also run it without installing: `npx @nocket/cli run "uname -a"`.
The binary name is `nocket`.

Requires Node.js >= 24.20 (WebAssembly JSPI). The CLI is built on
[`@nocket/node`](https://www.npmjs.com/package/@nocket/node) and supports the two
official templates: `@nocket/base` (alias `base`, built in) and `@nocket/alpine`
(alias `alpine`, Alpine Linux 3.24 with apk). Install packages inside the machine:
`/etc/kw-apk-enable` adds the community repository (npm, ffmpeg, …), then
`sudo apk add …` (python3, nodejs, npm, ffmpeg, …).

Named storage (`--storage <name>`) is a persistent data disk owned by one template
base, with metadata and an exclusive lock; without `--template` it resumes the
stored template. On Node the guest network is on by default: use `--no-net`, or
`--allow <host>` / `--deny <host>` (repeatable) to restrict egress.

Manage and back up named storages with `nocket storage`:

```sh
nocket storage list                       # NAME, TEMPLATE, CREATED, USED, STATUS
nocket storage list --json                # machine-readable array of storage entries
nocket storage export work backup.nocket  # compact sparse .nocket archive (default: <name>.nocket)
nocket storage import backup.nocket --name restored
nocket storage remove restored            # refused while a machine holds the storage
```

`export`/`remove` refuse a storage that is currently in use (`E_STORAGE`).
`import` validates the archive's magic, metadata, SHA-256 and kwsparse disk
layout before replacing anything; it refuses to overwrite an existing storage
unless `--force` is passed, and `--name <name>` imports under another name.
Archives are portable between Node and the browser helpers exported by
`@nocket/web` (`exportStorage`/`importStorage`).

Full documentation: https://github.com/mavec-ai/nocket

License: MIT. The bundled engine (`unkernel`) and Alpine image are GPL-2.0 with
a source offer in `THIRD-PARTY.md`.
