# Argus

The platform monorepo for the Argus ecosystem: the `agent` CLI and agent-engine, watchtower, the
loop-state MCP server, the shared libraries and the ecosystem manifest. Product
families are splitting out of it into `deanjstone-hl` (map: [argus-config/1134](https://github.com/deanjstone/argus-config/issues/1134));
`AGENTS.md` lists each split and where it went. Machine configuration
lives in [`argus-config`](https://github.com/deanjstone/argus-config) and
[`sys-admin`](https://github.com/deanjstone-hl/sys-admin), not here.

Agent-facing instructions are in [`AGENTS.md`](AGENTS.md). This file is
the human orientation.

## Layout

```
apps/        independently deployable or runnable units (services, Workers, CLIs, sites)
packages/    importable libraries, consumed via workspace:*, never deployed on their own
docs/        ADRs, architecture, specs, reference (see docs/README.md)
ecosystem/   manifest.json, the apps/projects/skills list the System Map draws
scripts/     CI (ci.sh), promotion (promote.sh), repo tooling and its tests
```

The `apps/` vs `packages/` rule is [ADR-010](docs/decisions/adr-010-monorepo-consolidation-and-layout.md).
Every package's role, and how it joined the repo, is the table at the top of
[`AGENTS.md`](AGENTS.md); per-package conventions are in
[`AGENTS.md`](AGENTS.md#package-conventions). Each package's own `README.md` covers how to run,
configure and deploy it, including its environment variable names.

## Prerequisites

- Node.js 22 or newer (`engines.node` is `>=22`).
- pnpm 12.13.0, pinned by `packageManager` in `package.json`. pnpm only: never npm or yarn.
- Optional: the CodeGraph trial. `.mcp.json` starts `argus-config/scripts/codegraph-serve.sh`, which serves one session at a time and exits quietly when the install is absent. Nothing needs to be set up for the rest of the repo to work.

## Setup and checks

```bash
pnpm install --frozen-lockfile   # root workspace
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run test                    # every root-workspace package
pnpm run test:scripts            # the repo-level tests under scripts/ (ci.sh adds --maxWorkers=1 outside GitHub Actions)
pnpm run docs:list               # every doc under docs/ with its summary and read_when
python3 scripts/check-deploy-concurrency.py   # every deploy-push workflow has a workflow-level concurrency block (needs PyYAML; also runs in test:scripts)
node scripts/ratchet.mjs         # ratchet checks: no new violation of a frozen rule (scripts/ratchets/); --tighten lowers a baseline after a fix
```

Ratchets freeze today's violation count per file in `scripts/ratchets/<rule>.baseline.json`. Existing code passes; a file above its frozen count fails `ci.sh` (the `Ratchets` step). After fixing violations, run `node scripts/ratchet.mjs --tighten` and commit the lower baseline. A baseline never rises.

Every package is a member of the root workspace. A package that carries its own pnpm workspace
and lockfile would be listed in `nested_packages` in `scripts/ci.sh` and excluded in
`pnpm-workspace.yaml`; none does today.

`scripts/ci.sh` is the single definition of CI; the GitHub workflow calls it too. Every mode takes the host-wide heavy lock ([argus-config/1506](https://github.com/deanjstone/argus-config/issues/1506)): `scripts/ci.sh` re-runs itself through `scripts/heavy-lock.sh`, so only one full check runs at a time on a host, whichever thread, hook or CI job starts it, and it also waits while memory `some avg60` is 10 or more. A queued run prints `waiting for the host lock` and starts when the holder ends; it exits 75 without running once `HEAVY_LOCK_TIMEOUT` (3600 s) passes. `scripts/heavy-lock.sh` and `scripts/heavy-lock.lock` are vendored byte-for-byte from argus-config (its `scripts/sync-heavy-lock.sh` rewrites both; never edit them here), and `scripts/heavy-lock.test.ts` fails on a copy that no longer matches its lock.

```bash
git config core.hooksPath .githooks   # once per clone: pre-push runs scripts/ci.sh --changed
pnpm check                            # the local check: scripts/ci.sh --changed
scripts/ci.sh --changed               # only what differs from origin/main, plus dependents
scripts/ci.sh                         # everything: root workspace, then any nested package
```

A whole check that passes on a clean checkout records its commit in the worktree's git directory (`ci-check-passed`), and the pre-push hook skips the gate when every pushed commit is that one and the pass is under a day old. So `pnpm check` followed by `git push`, or a push retried after the gate passed, runs the tests once. A new or amended commit, uncommitted or untracked files during the check, a failed or partial check (`root`, `nested`), or a caller's `CI_BASE_REF` all leave the gate running. GitHub CI never reads the record.

Serial mode ([argus#36](https://github.com/deanjstone-hl/argus/issues/36)): on a host with under 12 GiB of RAM
(WSL2, homelab) `pnpm check` and the pre-push hook run one package at a time, with `VITEST_MAX_WORKERS=1`
and a 1536 MB heap cap, so a full gate stays under the memory-pressure gate instead of starting about 20 node
and vitest processes at once. `CI_SERIAL=1` forces it, `CI_SERIAL=0` forces the parallel run, and
`CI_SERIAL_MAX_MEM_MB` moves the 12288 threshold. GitHub Actions keeps its parallelism unless `CI_SERIAL=1`.
With the hook serial there is no reason to push with `--no-verify`.

Run `pnpm check` once before marking a PR ready (work lands by branch + PR, merged with `gh pr merge --rebase --delete-branch` once every check on the head SHA is green) and quote its
result in the PR's test plan or the ticket's Resolution. Every push to `main` runs CI: no commit
subject or committer skips it. A push (and a pull request) runs only the tests its change touches:
`ci.yml` hands `scripts/ci.sh --changed` the push's `before` SHA (`CI_BASE_REF`), so the packages
it changed and their dependants run, a change confined to `docs/` runs only the docs index and the
scrub scan, and a change to a file a scripts test reads (`scripts/`, workflows, `links.json`,
deploy scripts, systemd units) runs the scripts suite. The whole suite runs once a day instead:
`daily-full.yml` (schedule, 15:00 UTC, and a dispatch) calls `ci.yml` in full, and its last job,
`Daily full suite passed`, is what the Release gate reads. The pnpm store is cached on
`pnpm-lock.yaml`.

CI runs the root workspace as three jobs side by side, one per part of `scripts/ci.sh root`: `checks`
(typecheck, lint, build, docs index, public-safe rules), `loop-state` (the slowest package's tests) and
`tests` (every other package's tests and the scripts suite). `scripts/ci.sh root` with no part, `pnpm check`
and the pre-push hook still run them all in one go.

## Links come from the registry

Every myargus and tailnet URL in this repo is built from `links.json`, the registry vendored from
[`deanjstone/frontend`](https://github.com/deanjstone/frontend) (ADR-0004). Code uses the vendored
builders (`appUrl`, `routeUrl`, `apiUrl`, `mcpUrl`, `switcherApps`, `COOKIE_DOMAIN`) from
`apps/watchtower/src/lib/links.ts`, `apps/watchtower-collector/src/lib/links.ts` and
`apps/agent-engine/src/lib/links.ts`; scripts use `bash scripts/links.sh api watchtower-api`. A
backend's environment may override an origin, never a path, and nothing carries a host fallback.

```bash
bash scripts/link-check.sh        # bans host literals, checks wrangler/Vite/manifest config and registry drift
bash scripts/vendor-links.sh vX.Y.Z   # re-vendor the registry from a frontend tag, then commit the result
```

`link-check` blocks in CI (`.github/workflows/link-check.yml`). `.link-check-ignore` lists the
files it does not scan; the ecosystem manifest's app `href`s are checked against the registry by
`scripts/ecosystem/links.ts` instead. Never edit a vendored file: change the registry in `frontend`.

## Storing a secret

A value goes into Bitwarden Secrets Manager through a hidden prompt, never a chat, a `!` command or a
typed command line. Env variables name the key and project, so nothing is hardcoded:

```bash
BWS_SECRET_KEY=<key> BWS_SIBLING_KEY=<existing-key-in-the-same-project> bash scripts/bws-store-secret.sh
bash scripts/bws-store-secret.sh --dry-run   # same variables; says create or replace, changes nothing
```

`BWS_PROJECT_ID` replaces `BWS_SIBLING_KEY`; `SECRET_NOTE`, `SECRET_EXPIRES`, `SECRET_PREFIX` and
`BWS_TOKEN_FILE` are optional. The write goes through the pinned Python SDK (`bitwarden-sdk==2.1.0`,
set up once as the runbook says), so the value never reaches a command line. Runbook: [`docs/runbooks/bws-store-secret.md`](docs/runbooks/bws-store-secret.md).

## Branches, PRs and releases

- Work on a branch in a worktree under `~/.t3/worktrees/argus/`; `~/repos/argus` is the deploy
  copy and is never edited. Open a PR to `main`; the owner's convention is a squash merge.
- Commits and PR titles are [Conventional Commits](CONTRIBUTING.md). Merging to `main` runs CI and
  deploys nothing and publishes no release. The push to `deploy` deploys and cuts no version: the
  `Release` workflow and its release scripts are removed (deanjstone-hl/config#1979). The `ecosystem`
  release asset is still published on the `deploy` push (`ecosystem-release.yml`).
- The PR template asks for a README line. A change to setup, commands, config, env or deploy
  must update the relevant README, or say in the PR why it needs none. The README guard check
  (`.github/workflows/readme-guard.yml`) enforces it.

## Deploying

Production deploys only from the `deploy` branch, fast-forwarded to a commit already on `main`.
Pushing `deploy` runs the per-target workflows in `.github/workflows/*-deploy*.yml` (Cloudflare
Workers and Pages, and `deploy.sh` on the homelab or WSL2 deploy runner).

This repository is public, so CI is hosted-first: every job in `ci.yml` and
`ecosystem-release.yml` runs on `ubuntu-latest` and reads no secret but the read-only `GITHUB_TOKEN`
in any workflow a pull request starts. The only jobs on the owner's hosts (`[self-hosted,
homelab, deploy]`, `[self-hosted, wsl2-deploy]`, or `[self-hosted, laptop-deploy]` when the repo variable `DEPLOY_HOST` is `laptop`) are in workflows that only a push to
`deploy` (or a dispatch, which needs write access) starts. `scripts/public-safe.test.ts` pins
this. The rules live in `scripts/public-safe-rules.ts`, which any public repository can run on its
own workflow directory (every `.yml` and `.yaml` file in it) with no dependency beyond Node 22: `node scripts/public-safe-rules.ts
[workflows-dir]` prints each violation and exits 1 (exit 2 when the directory is missing or an
unknown flag is passed). Pass `--no-bws-token` (`node scripts/public-safe-rules.ts --no-bws-token
[workflows-dir]`) for strict mode in public repositories that have moved to direct deploy: it fails
a workflow that names `BWS_ACCESS_TOKEN` at all while keeping the self-hosted rules unchanged. See
`docs/deploy-branch.md`, *Runners*, and `docs/public-cutover.md` for the fresh-history cutover
(`scripts/owner-steps/1207.sh`) and the private values, which live in Bitwarden Secrets Manager as
`ARGUS_<KEY>`.

No workflow holds a secret but the read-only `GITHUB_TOKEN` (and `SKILLS_READ_TOKEN`, unset). The
watchtower Worker deploy runs on the homelab deploy runner and `scripts/bws-env.sh` reads its values
there from Secrets Manager by key name, with the host's own token in `~/.bws_token`
([argus/325](https://github.com/deanjstone-hl/argus/issues/325); `docs/public-cutover.md`,
*Deploy values*). `scripts/ci.sh` fails a workflow that names `BWS_ACCESS_TOKEN`.
By hand there is no Actions secret to set: copy `apps/<app>/.env.example` to `.env` (gitignored,
mode 600) and fill each variable from the key its `# BWS secret <KEY>` comment names.

- Promote: the owner approves the promotion card on the ops hub. Break-glass is
  `scripts/promote.sh --dry-run <sha>` then `scripts/promote.sh <sha>`; these are owner steps.
- Roll back: `git revert` on `main`, then promote the revert. Never force-push `deploy`.
- Every `apps/*/deploy.sh` and the `wrangler` scripts refuse to run unless the checkout is at
  `origin/deploy`.
- What deploys from where, replay, and the manual paths: [`docs/deploy-branch.md`](docs/deploy-branch.md).

## Docs

- [`docs/README.md`](docs/README.md): map of `docs/`.
- [`docs/decisions/`](docs/decisions/), indexed in [`docs/DECISIONS.md`](docs/DECISIONS.md): ADRs.
- [`docs/architecture/`](docs/architecture/): how the system fits together.
- [`ecosystem/README.md`](ecosystem/README.md): the ecosystem manifest and how it reaches the hub.
- [`CONTRIBUTING.md`](CONTRIBUTING.md): commit format and the versioning model.

Issues are on GitHub (`deanjstone/argus`) and are the only backlog; there is no `TODO.md`.
