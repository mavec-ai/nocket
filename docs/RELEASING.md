# Releasing Nocket

Releases are automated with [Changesets](https://changesets.dev) and published
from GitHub Actions using **npm trusted publishing (OIDC)**. No `NPM_TOKEN`
secret exists or is needed; npm automatically generates provenance attestations
for every publish from this public repository.

## How the flow works

The workflow is [`.github/workflows/release.yml`](../.github/workflows/release.yml),
triggered on every push to `main`:

1. **Select mode** — checks whether `.changeset/*.md` files exist.
2. **Version** (when changesets exist) — runs `changeset version` and opens or
   updates a **Version Packages** pull request.
3. **Check, build, pack** (when there are no changesets but unpublished
   versions exist) — runs `bun run check` (lint, typecheck, build, unit and VM
   tests) and packs the publishable packages into an artifact.
4. **Publish** — downloads the packed artifact and publishes via OIDC trusted
   publishing, creating git tags and GitHub releases.

With no changesets and no unpublished versions, the workflow does nothing.

## Adding a changeset

```sh
bun run changeset
```

Choose the affected packages and bump type, write a short summary, and commit
the generated `.changeset/*.md` file with your change. After it lands on
`main`, the workflow opens the **Version Packages** PR. Review it, merge it, and
the publish job runs. (The version PR is created with `GITHUB_TOKEN`, so GitHub
does not trigger other workflows on it; the `pack` job runs `bun run check`
before anything is published.)

## One-time setup

### 1. GitHub organization setting

`changesets/action/version` creates the release PR with `GITHUB_TOKEN`, which
requires **Allow GitHub Actions to create and approve pull requests**:

- Organization `mavec-ai` → Settings → Actions → General → Workflow permissions →
  enable **Allow GitHub Actions to create and approve pull requests**.
- If the organization policy allows overriding per repository, the same setting
  under the repository's Settings → Actions → General works too. (At the time
  of writing, the organization policy blocks the repository-level override.)

Without this, the version job fails with
`GitHub Actions is not permitted to create or approve pull requests`.

### 2. Trusted publisher for each package (on npmjs.com)

For **each** of `@nocket/core`, `@nocket/node`, `@nocket/cli`, `@nocket/web`,
`@nocket/mcp`:

1. Open the package on npmjs.com → **Settings** → **Trusted publishing** →
   **GitHub Actions**.
2. Fill in:
   - **Organization or user:** `mavec-ai`
   - **Repository:** `nocket`
   - **Workflow filename:** `release.yml` (filename only, with `.yml`)
   - **Environment name:** leave blank
   - **Allowed actions:** enable **Allow npm publish** (direct publishing).
     Configurations created after September 3, 2026 allow only
     `npm stage publish` by default — direct publishes fail without this.
     `npm dist-tag` is optional and not needed for this workflow.
3. Save.

> **Important:** a new trusted publisher configuration expires after **2 days**
> unless it completes a successful publish. Add the configurations right before
> the first automated release, not weeks in advance. If one expires, delete it,
> create a new one, and release within 2 days.

> **New packages** (for example `@nocket/mcp` on its first release): npm needs
> the package to exist before a trusted publisher can be configured, or the
> first publish must be done interactively once with an account token/2FA (then
> revoke tokens and rely on trusted publishing for later releases). Configure
> `@nocket/mcp` before merging its first Version Packages PR.

You can configure the same trust relationships from a terminal logged in with
interactive 2FA (granular tokens with 2FA bypass are not accepted by
`npm trust`):

```sh
npm login
npx npm trust github @nocket/core --file release.yml --repo mavec-ai/nocket --allow-publish -y
npx npm trust github @nocket/node --file release.yml --repo mavec-ai/nocket --allow-publish -y
npx npm trust github @nocket/cli  --file release.yml --repo mavec-ai/nocket --allow-publish -y
npx npm trust github @nocket/web  --file release.yml --repo mavec-ai/nocket --allow-publish -y
npx npm trust github @nocket/mcp  --file release.yml --repo mavec-ai/nocket --allow-publish -y
npx npm trust list @nocket/core
```

### 3. Lock down token publishing after the first OIDC release

Once a trusted publish has succeeded, open each package's **Settings** →
**Publishing access** and select **Require two-factor authentication and
disallow tokens** (recommended by npm). Then revoke any old npm tokens under
account **Access Tokens**. Trusted publishers keep working; only long-lived
tokens are blocked.

## Provenance and repository metadata

Trusted publishing from GitHub Actions on a public repository automatically
attaches a provenance attestation to each published package — `npm publish`
does not need `--provenance`. For npm to accept the OIDC publish, every
`package.json` must keep `repository.url` pointing at
`git+https://github.com/mavec-ai/nocket.git` and the published packages must
stay public.

## Why not tokens?

Long-lived npm tokens can leak (for example by being pasted into a chat or CI
log) and keep working until revoked. Trusted publishing exchanges a short-lived
GitHub OIDC token for a one-time publish credential scoped to this repository
and workflow (`release.yml`), and never puts a reusable npm credential on the
runner. Do not add `NPM_TOKEN` to this repository.
