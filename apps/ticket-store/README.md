# @argus/ticket-store

Ticket store: markdown ticket files in git are the record, a SQLite index is rebuilt from them, tickets are ranked in one queue with a per-ticket breakdown, and a ticket is filed to GitHub with its issue URL written back. The spec is [docs/task-specs/ticket-store/design.md](../../docs/task-specs/ticket-store/design.md).

Nothing here needs `deanjstone/private`, BWS or the tailnet. The ticket folder is a setting.

## Run it

From the repo root, after `pnpm install`:

```bash
export TICKET_DIR=$PWD/apps/ticket-store/samples/tickets   # any folder of ticket files

pnpm -C apps/ticket-store ticket rank                       # pick order, with each score breakdown
pnpm -C apps/ticket-store ticket rank --json                # machine-readable queue for a picker
pnpm -C apps/ticket-store ticket new "Fix the thing" --repo example/web --type bug
pnpm -C apps/ticket-store ticket rebuild                    # index into <folder>/../index.db
pnpm -C apps/ticket-store ticket serve --port 3760          # GET /health, GET /rank
pnpm -C apps/ticket-store ticket file <id>                  # needs gh auth; writes issue: back
pnpm -C apps/ticket-store ticket refresh [--dry-run] [--json]  # needs gh auth; syncs states from GitHub
```

Flags: `--dir <folder>` overrides `TICKET_DIR`; `--db <file>` overrides the index path (also `TICKET_INDEX`).

### Machine-readable ranking (`ticket rank --json`)

`ticket rank --json` prints a JSON array in pick order (empty array `[]` when nothing is pickable) and accepts `--running-bugs <N>` and repeatable `--running-repo <owner/repo>`. Each entry carries `position`, `id`, `slot_key` (`owner/repo#number` when `issue:` is a GitHub issue URL, else `ticket:<id>` for loop-state), `title`, `repo`, `type`, `state`, `created`, `pinned`, `score`, `breakdown`, `issue` (URL or `null`), `issue_ref` (`owner/repo#number` or `null`), `file` (path to `<id>.md`), `body`, `parent`, `blocked_by`, `unblocks`, `portfolio`, `part_of_started_map`, `budget_exempt`, `saves`, and `extra` (unknown front matter such as `labels`).

### Matching GitHub issues and refreshing state

- `src/issue-ref.ts` exports `parseIssueUrl`, `parseIssueRef`, `ticketIssueRef`, `ticketSlotKey`, `matchesGithubIssue` and `findTicketByIssue`, so a picker can match any ticket with an `issue:` URL to its GitHub issue (`owner/repo#number` or URL, case-insensitively) and take it once.
- `ticket refresh` queries live GitHub issue states in batched GraphQL requests (`gh api graphql`) for every ticket that carries an `issue:` URL: reopened GitHub issues move `closed` → `open`, closed GitHub issues move `open`/`filed` → `closed`, unchanged tickets are not rewritten, and store-only tickets (no `issue:` URL) are skipped untouched. Unknown front matter and body text are preserved. Any lookup error leaves the affected file untouched and exits `1`.

## Sample tickets

`samples/tickets/` ships four tickets (a bug, a security fix, an efficiency ticket with a measured saving, and a portfolio task). They exist so a stranger can run `rank` and `rebuild` with no setup.

## Tests

```bash
bash ~/repos/argus-config/scripts/heavy-lock.sh pnpm -C apps/ticket-store test
```

Tests use temp folders and an injected GitHub creator. They never call GitHub.

## Deploy

Nothing is deployed. Running the index service on homelab is an owner step, not part of this package yet. When it is deployed, its install path and unit go in this package, not in argus-config.
