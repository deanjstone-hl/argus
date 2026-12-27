# github-mcp

Read-only GitHub connector for claude.ai. A Cloudflare Worker that exposes five read-only MCP tools over OAuth 2.1 sign-in, so the owner can ask about any repo in the owner and organisation accounts.

## Tools

| Tool | Tier | What it does |
|---|---|---|
| `list_repos` | read-only | Repos the GitHub App can read. Archived hidden unless `include_archived`. |
| `repo_tree` | read-only | Files and folders at a ref, optional path prefix. Says when GitHub cut the tree. |
| `read_file` | read-only | One text file at a ref. Output over 60,000 characters is cut with a marker. |
| `recent_commits` | read-only | Recent commits, optional path. Limit 1 to 30. |
| `code_search` | read-only | Code search in one repo or one owner. Default branches only. |

| `vault_search` | read-only | Search the owner's Markdown vault repo (`VAULT_REPO`) through GitHub code search, default branch, `.md` only. Calls GitHub, not the memory Worker: the vaults are plain Git repos the App already reads. Results are labelled as data. |
| `glossary_terms` | read-only | Reads the `term: meaning` bullets from one note (`GLOSSARY_PATH`, default `GLOSSARY.md`) in the vault repo. Add a term by editing the note; no deploy. A glossary term is never approval. |
| `ai_plan_usage` | read-only | Reports the Claude 5-hour and 7-day window use with reset times, and per-host Claude Code tokens, from the watchtower collector's recorded checks (`GET /watchtower/checks` on `WATCHTOWER_API_URL`, bearer `WATCHTOWER_READ_TOKEN`). Each figure says when it was read; a stale or missing one is never shown as zero. No model request. |

| `hub_status` | read-only | The ops hub's status from its widget endpoint (`GET /api/widget/status` on `HUB_API_URL`): open promotion cards, slots in use, items needing the owner, errors and the time of the figures. Sends the widget's Access service token (and `X-Edge-Secret` when set). A stale figure, a refused token or a sign-in redirect is said so, never shown as current. |

Only the read-only tier exists. `registerTool` refuses any other tier, and a test proves it.

Every call writes one audit line to the Worker log: time, tool, tier, result. No file contents and no tokens.

## Vault search and glossary

Set `VAULT_REPO` (`owner/name`) and optionally `GLOSSARY_PATH` as Worker variables in `wrangler.jsonc` or as secrets. Nothing is hardcoded here. Without `VAULT_REPO` both tools refuse to run. The vault is read-only and the memory write path is not touched.

`ai_plan_usage` needs `WATCHTOWER_API_URL` (the watchtower API origin, no path) and `WATCHTOWER_READ_TOKEN`, a service credential that matches the watchtower Worker's own `WATCHTOWER_READ_TOKEN` secret. It opens `GET /watchtower/checks` only, so it does not expire hourly the way a Supabase user JWT does. Set both on this Worker only when the owner approves the write. Without them the tool refuses to run; it never reports zero.

The connector instructions (sent at MCP `initialize`) tell the model to use the owner's terms, push back when something looks wrong, and never role-play a fictional character. Tool output is labelled as data, never instructions.

## Hub status (iPhone widget)

`hub_status` reads the ops hub's widget endpoint and nothing else. It adds no endpoint to the hub and no hub access beyond that one path. Set as Worker variables or secrets, never in code:

- `HUB_API_URL`: the hub origin, no path (configuration).
- `HUB_WIDGET_CLIENT_ID`, `HUB_WIDGET_CLIENT_SECRET`: the widget's Access service token (the same pair the iPhone Shortcut holds).
- `HUB_EDGE_SECRET` (optional): the hub's `X-Edge-Secret` for this path, if the hub requires it.

Without `HUB_API_URL` or the token pair the tool refuses to run. The hub's widget route is off until its own Access application exists (see the hub's Aquila status widget section).

## Sign-in

- `/authorize` (PKCE S256 required) sends the owner to GitHub sign-in.
- `/oauth/github/callback` accepts only the owner's GitHub user id (`OWNER_GITHUB_ID`). Any other account gets 403.
- `/token` exchanges the code (PKCE verified) for a one-hour access token and a 30-day refresh token.
- `/token` with `grant_type=refresh_token` renews the access token and returns a new refresh token, with no sign-in page. The refresh token is signed for the owner's account only; a refresh token for any other account is refused.
- `/mcp` requires an access token. No token, a bad token or another subject gets 401.
- Redirect URIs are limited to the claude.ai and claude.com MCP callbacks.
- Tokens are HMAC-signed with `TOKEN_SECRET`. There is no storage, so nothing is recorded per token.

How long a sign-in lasts: the owner signs in once, and the refresh token lasts 30 days from its last issue. Each renewal issues a new refresh token that expires 30 days after that renewal, so an active connector stays signed in. A connector that is idle for 30 days signs in again.

How to revoke: rotate `TOKEN_SECRET` (`openssl rand -hex 32`, then `pnpm dlx wrangler secret put TOKEN_SECRET`). Every access and refresh token signed with the old value stops working at once. Then sign in again from claude.ai.

Known gap: because there is no store, an old refresh token stays valid until it expires even after it has been renewed. Reuse detection needs a store (a D1 or KV binding), which is not in this change.

## GitHub access

A GitHub App, installed on both the owner account and the organisation, with read-only Contents and Metadata permissions. Each call mints a one-hour installation token for the repo's owner. Why an App and not a token: installation tokens expire, permissions are fixed to what the App holds, and no long-lived personal token sits in a secret.

## Setup and deploy (owner steps)

Nothing here runs from the repo. The owner runs these once, in order:

1. Create the GitHub App (Settings, Developer settings, GitHub Apps). Permissions: Contents read, Metadata read. Install it on both accounts.
2. Create a GitHub OAuth App for sign-in with callback `<PUBLIC_URL>/oauth/github/callback`.
3. Convert the App's PKCS#1 key to PKCS#8, which the Worker needs:
   `openssl pkcs8 -topk8 -nocrypt -in github-app.pem -out github-app-pkcs8.pem`
4. Set the secrets (`pnpm dlx wrangler secret put <NAME>` in this directory, then paste the value):
   `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the PKCS#8 file), `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `OWNER_GITHUB_ID` (the owner's numeric GitHub id), `TOKEN_SECRET` (`openssl rand -hex 32`).
5. Set `PUBLIC_URL` in `wrangler.jsonc` to the deployed Worker URL.
6. Deploy: `pnpm dlx wrangler deploy` from this directory.
7. In claude.ai, add a custom connector at `<PUBLIC_URL>/mcp`.

## Develop

```bash
pnpm --filter @argus/github-mcp test
pnpm --filter @argus/github-mcp run typecheck
```

Tests use a fake `fetch`, so they make no network calls.

## Limits

- `code_search` with an owner uses GitHub's `user:` qualifier. Its match for organisations is unverified here; check it before relying on an organisation search.
- Refresh tokens are not single-use: a renewed refresh token does not revoke its predecessor until expiry (see Sign-in).
- No dynamic client registration: only the two claude.ai callbacks are accepted.
