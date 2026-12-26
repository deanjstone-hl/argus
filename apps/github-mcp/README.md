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

Only the read-only tier exists. `registerTool` refuses any other tier, and a test proves it.

Every call writes one audit line to the Worker log: time, tool, tier, result. No file contents and no tokens.

## Sign-in

- `/authorize` (PKCE S256 required) sends the owner to GitHub sign-in.
- `/oauth/github/callback` accepts only the owner's GitHub user id (`OWNER_GITHUB_ID`). Any other account gets 403.
- `/token` exchanges the code (PKCE verified) for a one-hour access token.
- `/mcp` requires that token. No token, a bad token or another subject gets 401.
- Redirect URIs are limited to the claude.ai and claude.com MCP callbacks.
- Tokens are HMAC-signed with `TOKEN_SECRET`. There is no storage and no refresh token: claude.ai signs in again after an hour.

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
- No refresh tokens: sign-in repeats hourly.
- No dynamic client registration: only the two claude.ai callbacks are accepted.
