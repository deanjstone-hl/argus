import { Hono } from 'hono'
import {
  isAllowedRedirectUri,
  isOwner,
  pkceS256Matches,
  signPayload,
  verifyPayload,
} from './auth.ts'
import type { Env, Fetcher } from './env.ts'
import { handleRpc } from './mcp.ts'
import { writeAuditEntry, type AuditEntry } from './audit.ts'
import { buildRegistry } from './tools.ts'

const ACCESS_TTL_SECONDS = 3600
const CODE_TTL_SECONDS = 60
const PENDING_TTL_SECONDS = 600
const REFRESH_TTL_SECONDS = 30 * 24 * 3600

export interface AppDeps {
  fetcher: Fetcher
  now: () => number
  audit: (entry: AuditEntry) => void
}

const defaultDeps = (): AppDeps => ({
  fetcher: (input, init) => fetch(input, init),
  now: () => Math.floor(Date.now() / 1000),
  audit: (entry) => writeAuditEntry(entry),
})

const unauthorized = (c: { body: (b: string, s: number, h: Record<string, string>) => Response }, description: string) =>
  c.body(description, 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${'/.well-known/oauth-protected-resource'}", error="invalid_token"`,
  })

export const createApp = (depsOverride: Partial<AppDeps> = {}) => {
  const deps: AppDeps = { ...defaultDeps(), ...depsOverride }
  const registry = buildRegistry()
  const app = new Hono<{ Bindings: Env }>()

  app.get('/.well-known/oauth-protected-resource', (c) =>
    c.json({ resource: c.env.PUBLIC_URL, authorization_servers: [c.env.PUBLIC_URL] }),
  )

  app.get('/.well-known/oauth-authorization-server', (c) =>
    c.json({
      issuer: c.env.PUBLIC_URL,
      authorization_endpoint: `${c.env.PUBLIC_URL}/authorize`,
      token_endpoint: `${c.env.PUBLIC_URL}/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    }),
  )

  app.get('/authorize', async (c) => {
    const query = c.req.query()
    if (query.response_type !== 'code' || query.code_challenge_method !== 'S256' || !query.code_challenge) {
      return c.text('authorize needs response_type=code and PKCE S256', 400)
    }
    if (!query.redirect_uri || !isAllowedRedirectUri(query.redirect_uri)) {
      return c.text('redirect_uri is not allowed', 400)
    }
    const pending = await signPayload(
      {
        kind: 'pending',
        exp: deps.now() + PENDING_TTL_SECONDS,
        redirectUri: query.redirect_uri,
        codeChallenge: query.code_challenge,
        clientState: query.state ?? '',
      },
      c.env.TOKEN_SECRET,
    )
    const github = new URL('https://github.com/login/oauth/authorize')
    github.searchParams.set('client_id', c.env.GITHUB_OAUTH_CLIENT_ID)
    github.searchParams.set('state', pending)
    github.searchParams.set('redirect_uri', `${c.env.PUBLIC_URL}/oauth/github/callback`)
    return c.redirect(github.toString(), 302)
  })

  app.get('/oauth/github/callback', async (c) => {
    const code = c.req.query('code')
    const pending = await verifyPayload(c.req.query('state') ?? '', c.env.TOKEN_SECRET, 'pending', deps.now())
    if (!code || !pending) return c.text('sign-in expired or invalid; start again from claude.ai', 400)

    const tokenResponse = await deps.fetcher('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: c.env.GITHUB_OAUTH_CLIENT_ID,
        client_secret: c.env.GITHUB_OAUTH_CLIENT_SECRET,
        code,
        redirect_uri: `${c.env.PUBLIC_URL}/oauth/github/callback`,
      }),
    })
    const grant = (await tokenResponse.json()) as { access_token?: string }
    if (!grant.access_token) return c.text('GitHub sign-in failed', 400)

    const userResponse = await deps.fetcher('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${grant.access_token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'argus-github-mcp',
      },
    })
    const user = (await userResponse.json()) as { id?: number }
    if (typeof user.id !== 'number' || !isOwner(user.id, c.env.OWNER_GITHUB_ID)) {
      deps.audit({ tool: 'sign_in', tier: 'read-only', result: 'refused' })
      return c.text('this GitHub account is not allowed', 403)
    }

    const authCode = await signPayload(
      {
        kind: 'code',
        exp: deps.now() + CODE_TTL_SECONDS,
        sub: String(user.id),
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
      },
      c.env.TOKEN_SECRET,
    )
    const redirect = new URL(String(pending.redirectUri))
    redirect.searchParams.set('code', authCode)
    if (pending.clientState) redirect.searchParams.set('state', String(pending.clientState))
    return c.redirect(redirect.toString(), 302)
  })

  const issueTokens = async (c: { env: Env }, sub: string) => {
    const accessToken = await signPayload(
      { kind: 'access', exp: deps.now() + ACCESS_TTL_SECONDS, sub },
      c.env.TOKEN_SECRET,
    )
    const refreshToken = await signPayload(
      { kind: 'refresh', exp: deps.now() + REFRESH_TTL_SECONDS, sub },
      c.env.TOKEN_SECRET,
    )
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_SECONDS,
      refresh_token: refreshToken,
    }
  }

  app.post('/token', async (c) => {
    const form = await c.req.formData()
    const grantType = form.get('grant_type')
    if (grantType === 'refresh_token') {
      const refreshPayload = await verifyPayload(
        String(form.get('refresh_token') ?? ''),
        c.env.TOKEN_SECRET,
        'refresh',
        deps.now(),
      )
      if (!refreshPayload || !isOwner(String(refreshPayload.sub), c.env.OWNER_GITHUB_ID)) {
        return c.json({ error: 'invalid_grant' }, 400)
      }
      return c.json(await issueTokens(c, String(refreshPayload.sub)))
    }
    if (grantType !== 'authorization_code') return c.json({ error: 'unsupported_grant_type' }, 400)
    const verifier = String(form.get('code_verifier') ?? '')
    const codePayload = await verifyPayload(String(form.get('code') ?? ''), c.env.TOKEN_SECRET, 'code', deps.now())
    if (!codePayload || form.get('redirect_uri') !== codePayload.redirectUri) {
      return c.json({ error: 'invalid_grant' }, 400)
    }
    if (!(await pkceS256Matches(verifier, String(codePayload.codeChallenge)))) {
      return c.json({ error: 'invalid_grant' }, 400)
    }
    return c.json(await issueTokens(c, String(codePayload.sub)))
  })

  app.post('/mcp', async (c) => {
    const header = c.req.header('Authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
    const access = token ? await verifyPayload(token, c.env.TOKEN_SECRET, 'access', deps.now()) : null
    if (!access || !isOwner(String(access.sub), c.env.OWNER_GITHUB_ID)) {
      deps.audit({ tool: 'mcp', tier: 'read-only', result: 'refused' })
      return unauthorized(c, 'missing or invalid token')
    }
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400)
    }
    const reply = await handleRpc(
      body,
      registry,
      { env: c.env, fetcher: deps.fetcher, nowSeconds: deps.now() },
      deps.audit,
    )
    if (reply.status === 202) return c.body(null, 202)
    return c.json(reply.body, reply.status as 200)
  })

  return app
}

const app = createApp()
export default app
