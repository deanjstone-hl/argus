---
title: Ticket store — spec for apps/ticket-store
status: draft
date: 2026-12-14
summary: "Spec for the ticket store: markdown ticket files in git as the record, a rebuildable SQLite index, one ranked queue with a per-ticket breakdown, and filing to GitHub"
read_when:
  - "working on the ticket store, its ranking, its index service or filing tickets to GitHub"
  - "deciding where a ticket lives before and after it is filed"
---

## Context

Four store decisions were settled on the homelab ticket store map in `deanjstone/private` (private#35), and the tool research (private#42) recommended building rather than adopting. This spec turns those into a buildable shape. The code lives in `apps/ticket-store`; the folder of ticket files is a setting, so nothing here needs `deanjstone/private`, BWS or the tailnet.

## Decisions this spec carries

| Decision | Source | What it means here |
|---|---|---|
| Split by state | private#36 | A ticket is a file until it is filed. After filing the GitHub issue is the only place to look; the file keeps the `issue:` URL. |
| Files are the record, the index is rebuilt | private#38 | Markdown files in git are the source. The SQLite index is a cache: drop it and `rebuild` restores it. |
| Filing works with homelab down | private#38 | Filing reads and writes files and calls GitHub; it never calls the index service. Picking pauses when the index is unreachable. |
| One queue: pins, then weighted score | private#37 | Pinned tickets first, then the score, highest first, with a breakdown per ticket. |
| Build in `argus`, then `agent-loop` | private#39 | Code here; the folder is a setting; sample tickets ship with it. |

## Ticket file

One file per ticket, named `<id>.md`, in the ticket folder. YAML front matter, then a markdown body.

```markdown
---
id: cut-api-calls-by-caching-4b9d1e
title: Cache the repo listing to cut API calls
repo: example/service
type: efficiency          # bug | security | efficiency | feat | dev
state: open               # open | filed | closed
created: 2026-11-20       # ISO date; drives the age factor
pinned: false
held: false
portfolio: false          # optional; the portfolio-work factor
part_of_started_map: false
unblocks: []              # ids this ticket unblocks
blocked_by: []           # the only stored link; the reverse is derived
parent: null              # optional map or parent ticket id
saves:                    # required before an efficiency ticket scores
  resource: GitHub REST calls per hour
  today: 600
  expected: 120
  source: rate-limit log, sampled over one day
budget_exempt:            # optional; the owner's words, date and optional end
  by: owner
  quote: "..."
  at: 2026-12-13T07:23:00+11:00
  until: 2026-12-20
issue: https://github.com/example/service/issues/1   # written back on filing
---

Body: the work, in markdown.
```

Rules:

- **Ids cannot collide** when two hosts file while offline. An id is the title's slug plus six random hex characters.
- **Unknown front matter is kept** on every rewrite. A tool that edits the ticket must not drop a key it does not know.
- **Record limit: 256 KB** per file (owner, 15 Dec 2026, argus#279; first set at 32 KB on 13 Dec 2026, then 128 KB). A write over the limit is refused.
- **`blocked_by` is stored once.** A ticket's blockers are read from its own file; the reverse link is derived by the index.

## Ranking

Pinned tickets sort first. The rest sort by score, highest first. Ties are broken by a repo with no running worker going first, then by id.

Score factors (owner's weights, private#37):

| Factor | Points | Rule |
|---|---|---|
| efficiency | 40 | `type: efficiency` and a `saves:` block is present |
| security | 30 | `type: security` |
| bug | 20 | `type: bug` |
| portfolio | 15 | `portfolio: true` |
| started map | 10 | `part_of_started_map: true` |
| unblocks | 3 each, max 15 | count of `unblocks` |
| age | 1 per whole week, max 10 | from `created` |

Every factor is listed in the breakdown, zero or not, so the owner can read why a ticket sits where it does.

Eligibility, applied before sorting:

- `closed` tickets are out.
- `held: true` tickets are out. A whole-repo hold stays a setting outside this spec.
- A ticket with a `blocked_by` id that is still open is out.
- One bug runs at a time: while a bug is running, no bug ticket is picked.

`budget_exempt` lives on the ticket and does not change the score. The ticket model keeps it; the picker does not act on it yet (the budget rung is not in this code).

## Index service

- One SQLite database, rebuilt from the files by `ticket rebuild`. The rebuild writes a temp file and renames it over the old one, so a crash never leaves half an index.
- The service (`ticket serve`) is read-only: `GET /health` and `GET /rank`. Filing never goes through it.
- Backup is `git push` of the ticket folder; restore is a clone plus `ticket rebuild`.
- Homelab down: `new`, `file` and `rank` still work from the files on any host. Only the service and any picker that needs it pause.

## Filing to GitHub

`ticket file <id>`:

1. Read the file. If it already has an `issue:` URL, return that URL. Never file twice.
2. Create the issue with `gh issue create -R <repo>`, body passed by `--body-file`.
3. Write the URL into the file and set `state: filed`.

If GitHub refuses, the file is left as it was. The create is injected, so the tests never reach GitHub.

## Out of scope for this spec

- The backfill and migration of open issues (private#40 acceptance criterion). It runs after the store exists and is a separate ticket.
- The hosting unit and install path on homelab (`deploy`). Nothing here is deployed.
- Retiring wave labels in the picker. That is phase 2 of private#35.
- Authentication on the index service. It binds to `127.0.0.1` by default; the owner decides the exposure when it is deployed.
