---
summary: "How argus deploys: production moves only when the owner promotes main to the deploy branch; what runs where, promote, roll back, manual paths"
read_when:
  - "deploying or promoting anything in argus"
  - "editing a deploy workflow, a deploy.sh or a package's deploy script"
  - "asking why a merge to main did not deploy"
---

# Deploying argus: the deploy branch

Production deploys only from the `deploy` branch. Merging to `main` builds and tests, but
deploys nothing, cuts no version and publishes no release or release asset (argus#1168). The owner moves `deploy` forward to a commit that
is already on `main`, and that push runs the production workflows. Model and decisions:
argus-config#504 (map), #506, #507, #508, #509, #519, #548. Pilot: myargus
(argus-config#510). Roll-out here: argus-config#600 (agent work) and #520 (owner steps).

## What deploys from where

| Event | Workflow | Result |
|---|---|---|
| push to `main` | `ci.yml` | build, test what the push changed (`scripts/ci.sh --changed` against the push's `before` SHA); no deploy |
| schedule (15:00 UTC daily), or a dispatch | `daily-full.yml` | calls `ci.yml` in full; its job `Daily full suite passed` is the whole-suite verdict |
| push to `main` touching `ecosystem/**`, weekly, or a dispatch | `ecosystem-skills.yml` | the ecosystem manifest's skill entries against the installed skills (needs `SKILLS_READ_TOKEN`, skips without it); never on a pull request |
| push to `deploy` touching `ecosystem/manifest.json`, or a dispatch on `deploy` | `ecosystem-release.yml` | validates the manifest and replaces the `ecosystem.json` asset of the `ecosystem` release, which the ops hub fetches hourly (`ecosystem/README.md`) |
| push to `deploy` touching `apps/watchtower/**`, `packages/watchtower-contract/**` or `packages/bearer-auth/**`, or a dispatch on `deploy` | `watchtower-deploy-worker.yml` | on the homelab runner: values read on the host (`scripts/bws-env.sh`), dry-run, D1 migrations, then the `argus-watchtower-api` Worker |
| push to `deploy` touching `apps/loop-state-mcp/**`, or a dispatch on `deploy` | `loop-state-mcp-deploy.yml` | on the homelab runner: moves the deploy copy `~/repos/argus` to `origin/deploy`, runs `apps/loop-state-mcp/deploy.sh` from it (`.env` from BWS, build, restart `loop-state-mcp.service`), then reads `/healthz` and the unit's start time back. The unit runs from that copy, so the job's own checkout is never what gets built (argus#1051) |
| push to `deploy` touching `apps/watchtower-collector/**`, or a dispatch on `deploy` | `watchtower-collector-deploy.yml` | on the homelab runner: the same deploy-copy run of `apps/watchtower-collector/deploy.sh`, then the unit's start time and `dist/` read back |
| push to `deploy` touching `apps/agent-engine/**`, or a dispatch on `deploy` | `agent-engine-deploy.yml` | on the WSL2 deploy runner: `apps/agent-engine/deploy.sh` from `~/repos/argus` at `deploy` (build, sync to `~/.argus/agent-engine`, restart `agent-engine.service`), then `/health` and the unit's start time read back |
| push to `deploy` touching `apps/agent-cli/**`, or a dispatch on `deploy` | `agent-cli-deploy.yml` | on the WSL2 deploy runner: `apps/agent-cli/deploy.sh` (build, sync to `~/.argus/agent-cli`, shim), then the installed `dist/index.js` compared with the build |
| push to `deploy` touching `apps/watchtower-usage-shim/**`, `packages/bearer-auth/**` or `packages/watchtower-contract/**`, or a dispatch on `deploy` | `watchtower-usage-shim-deploy.yml` | on the WSL2 deploy runner: `deploy.sh` (`.env` from BWS, build, restart `watchtower-usage-shim.service`), then the unit's start time read back |

### Runners

This repository is public (argus#1207), so a fork's pull request can start any workflow that has a
`pull_request` trigger. Every job runs on `ubuntu-latest` except the ones that run `deploy.sh` against a unit
on a host of the owner's. Those are in workflows that only a push to `deploy` (or a dispatch, which needs write
access) starts, never in `ci.yml` or any workflow with a `pull_request` trigger: `[self-hosted, homelab, deploy]`
for the homelab units and `[self-hosted, wsl2-deploy]` for the WSL2 ones. The pull request dry run of
the three homelab units is `deploy-dry-run.yml`, hosted. There is no `CI_RUNS_ON` variable. `scripts/public-safe.test.ts`
pins the rules and `scripts/deploy-branch.test.ts` pins the lists.

### WSL2 targets

The four WSL2 workflows run on the `wsl2-deploy` self-hosted runner, a `systemd --user` unit on the
owner's laptop (argus-config `docs/runbooks/wsl2-deploy-runner.md`, argus#1025). The three workflows
that pick their runner by the repo variable `DEPLOY_HOST` (argus#482) run on `[self-hosted, laptop-deploy]`
when it is `laptop`, and on `wsl2-deploy` when it is unset or `wsl2`. Setting the variable and registering
the laptop runner are owner steps. Each moves the
deploy copy `~/repos/argus` to `origin/deploy`, installs the target's dependencies there and runs
the target's own `deploy.sh`; the copy is where the units run from, and it rests detached at `origin/deploy` afterwards (see *Gotchas*). Rules:

- **Asleep means queued.** The runner is online only while the laptop is awake. An approval given
  while it sleeps deploys when it wakes (GitHub fails a job that waits about 24 hours). Check the
  Actions tab, not the card, before assuming a target is live. A second promotion that arrives while
  one is queued replaces the pending run of the same target; the survivor deploys the head of
  `deploy` either way.
- **No pull request job.** The runner is the owner's machine, so no PR can run on it. The only
  checks before the first run are `scripts/deploy-branch.test.ts` and the target's own tests.
- **Deploy-time env files live outside the deploy copy.** Every one follows the same rule,
  `~/.config/argus/<app>.env`, so an agent can fix it
  ([argus-config#1267](https://github.com/deanjstone/argus-config/issues/1267)); helper `scripts/lib/app-env.sh`.

`scripts/deploy-branch.test.ts` fails when a new `apps/*/wrangler.jsonc` has neither a deploy workflow nor a named reason.

Path filters apply to the range a push brings. Creating `deploy` at a commit already on
`main` may start no path-filtered workflow [speculation: GitHub does not document the
filter for a new branch that brings no new commits]. That is harmless while production
already matches `main`; run the workflow's last `main` run as the check.

A push that changes only `pnpm-lock.yaml` reaches every app workflow, because each lists it in
`paths:`. Each then runs a hosted `scope` job, `scripts/deploy/deploy-scope.mjs`, and the deploy job
starts only when that app's own files, one of the install inputs (`package.json`,
`pnpm-workspace.yaml`, `.npmrc`) or the app's resolved dependency set changed (argus#351). A lockfile
change that touches no deployed app starts no deploy job. A dispatch always deploys.

## No versions

The push to `deploy` deploys and nothing else. The `Release` workflow, its gate and the release
scripts are removed (deanjstone-hl/config#1979). `package.json` versions and `CHANGELOG.md` do not
move, and the existing `v<X.Y.Z>` and `@argus/<name>-vX.Y.Z` tags stay as history. A rollback is a
revert on `main` plus a promotion.

## See what is merged but not deployed

```bash
git fetch origin && git log --oneline origin/deploy..origin/main
```

## Promote

Run it from a T3 **approval-required** thread or a terminal. The deploy gate asks for live
approval there and denies it in every other permission mode (argus-config#548).

```bash
scripts/promote.sh --dry-run <sha>   # what would ship, and the exact push
scripts/promote.sh <sha>             # git push origin <sha>:refs/heads/deploy
gh run list --branch deploy --limit 5
```

`<sha>` is any commit on `origin/main`, not only a release tag. `scripts/promote.sh main`
promotes the tip. The push is fast-forward only: the script refuses a SHA that is not on
`main` or that would move `deploy` backwards.

### A commit carrying the skip-CI marker cannot be promoted

Until argus#1066 the release bot appended the skip-CI marker to its `chore(release):` commit
on `main`; those commits stay in history, and the rule below still covers them (and any commit
that carries the marker). GitHub
runs no push-triggered workflow when the head commit of a push carries the marker (a
bracketed `skip ci`, `ci skip`, `no ci`, `skip actions` or `actions skip` anywhere in the
message, or a `skip-checks: true` trailer), so a push of `deploy` to that commit moves the
branch and deploys nothing (argus-config#1060). Before argus#1066 the newest SHA on `main` was
usually such a release commit.

- `scripts/promote.sh` refuses such a target, on a dry run too, and prints the nearest
  first-parent ancestor without the marker as the command to run. It never ships that SHA on
  its own: the deploy gate approves the literal command it was shown. When nothing
  deployable lies ahead of `deploy`, it says so and suggests nothing.
- The ops hub card never targets such a commit. It steps back to the newest earlier
  candidate without the marker, for a flagged SHA too (the flag stays on the card), and the
  owner approves the SHA the card shows. When every commit ahead of `deploy` carries the
  marker, the target is empty and the guard says `skip-marker` until the next commit lands.
  Approve checks the message again live, which covers a repo with no `deploy` branch yet.

Only the head commit of the push counts: a marker deeper in the range is harmless.

### Replay a promotion that ran no workflow

Every workflow in the table above that deploys on a push to `deploy` also takes a
`workflow_dispatch`, and refuses to deploy from any other ref. Path filters plan from the
push's own range, so a skipped push is never picked up by the next one. A dispatch redeploys
that target at the head of `deploy`, and the owner picks which targets to replay: those
whose `paths:` match the files the skipped range changed. A dispatch is a deploy, so it
needs the same live approval as a promotion, and an agent never runs one.

```bash
gh workflow run <workflow-file> -R deanjstone/argus --ref deploy
```

The workflow file must already exist on `deploy`, so a new workflow can be dispatched only
after a promotion has carried it there; that promotion deploys the target on its own.

## Roll back

A rollback is a deploy, and it never force-pushes `deploy`:

1. `git revert <bad-sha>` on a branch, open a PR, merge it to `main`.
2. `scripts/promote.sh <the revert's SHA on main>`.

## Manual paths

Every manual production path refuses to run unless the checkout's `HEAD` is `origin/deploy`
with no uncommitted changes to tracked files (argus-config#519). The check is
`scripts/require-deploy-checkout.sh`; it asks origin directly and fails closed.

The guard also takes one per-host deploy lock (argus-config#1156), `~/.cache/argus-deploy.lock`,
shared with every repo's guard, before its checks. Two deploys on a host never run together:
the homelab runner can take two jobs at once, each `deploy`-push workflow has its own
`concurrency` group, and the workflows share the one deploy copy `~/repos/argus`. A
break-glass `deploy.sh` is covered too. A holder keeps the lock until the guard's parent (the
`deploy.sh` or the shell running a `pnpm run deploy` chain) exits; a second guard call under
the same parent goes through. It waits `ARGUS_DEPLOY_LOCK_WAIT` seconds (default 3600), then
refuses with exit 1 naming the holder. `ARGUS_DEPLOY_LOCK_MAX_HOLD` (7200) caps a holder,
`ARGUS_DEPLOY_LOCK_FILE` moves the file, `ARGUS_DEPLOY_LOCK=off` skips it. The lock starts
at the guard, so a workflow's earlier step that moves the deploy copy (`git switch --detach
origin/deploy`) is not inside it. Tests: `scripts/deploy-lock.test.ts`.

```bash
git fetch origin deploy && git switch --detach origin/deploy
apps/agent-engine/deploy.sh homelab
```

| Path | Guard |
|---|---|
| `apps/*/deploy.sh` (agent-cli, agent-engine, loop-state-mcp, watchtower-collector, watchtower-usage-shim) | calls the checkout guard first |
| `pnpm run worker:deploy` in watchtower | `bash ../../scripts/require-deploy-checkout.sh && …` |

The memory MCP server, with its Worker, stdio release and `memory-mcp-fetch-install` timer, moved to
[`deanjstone/agent-memory`](https://github.com/deanjstone/agent-memory) (`apps/memory-mcp`) ([#1071](https://github.com/deanjstone/argus/issues/1071)),
which deploys from its own `deploy` branch; argus holds no workflow or script for it. The shared inbox
(`argus-email` Worker, `mail.myargus.cc`) did the same: it moved to
[`deanjstone/email`](https://github.com/deanjstone/email) ([#1073](https://github.com/deanjstone/argus/issues/1073)),
which deploys from its own `deploy` branch, and `apps/email` and its workflow were removed from argus
([#1173](https://github.com/deanjstone/argus/issues/1173)).

A package that ships a raw `wrangler deploy` outside its `package.json` script is not
covered by the script; the deploy gate hook still holds it for live approval.

`./deploy.sh verify`-style read-only checks are not production changes and are not guarded.

## Tests

`scripts/deploy-branch.test.ts` covers `promote.sh`, the guard, and the wiring: every
`deploy.sh`, every wrangler or remote-migration script and the workflow triggers. Each
`deploy.sh` that has its own suite also has the fixture
`scripts/test-support/make-deploy-checkout.sh`, which makes a scratch directory a checkout
at `origin/deploy`.

## Gotchas

- **A push made with `GITHUB_TOKEN` triggers no other workflow.** A workflow that moved
  `deploy` would move the branch and deploy nothing. Promotion is a local push with the
  owner's own credentials; `promote.sh` refuses to run inside GitHub Actions.
- **Never squash-merge `main` into `deploy`.** It would fork the branches. Promotion is a
  fast-forward push only.
- **`watchtower-deploy-worker.yml` runs `pnpm exec wrangler deploy`, not
  `pnpm run worker:deploy`,** for the same reason, after a dry-run and the D1 migrations (with
  `CLOUDFLARE_D1_TOKEN`). The owner decided on 31 Oct 2026 that the Worker deploys on promote
  (argus#983); the first run ships everything merged to `apps/watchtower` since the last
  manual `worker:deploy`.
- **Between merging the retargeted workflows and the first promotion, nothing deploys.**
  Create `deploy` straight after merging that change.
- **`~/repos/argus` stays on `main`, so a manual deploy from it is refused.** Deploy from a
  detached worktree at `origin/deploy`:
  `git -C ~/repos/argus worktree add --detach ~/.t3/worktrees/argus/deploy origin/deploy`
  (then `git -C ~/.t3/worktrees/argus/deploy checkout --detach origin/deploy` after each
  promotion). Homelab's
  `repo-git-sync` tracking `deploy` for argus (argus-config#507) is separate work.
