import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createApp } from '../src/worker.ts'
import { signPayload } from '../src/auth.ts'
import { fakeFetch, json, testEnv, type Route } from './helpers.ts'

const NOW = 1_800_000_000
const BASE = 'https://connector.test'
const VERIFIER = 'verifier-value-that-is-long-enough-1234567890'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const THIRTY_DAYS = 30 * 24 * 3600

const githubRoutes = (githubUserId: number): Route[] => [
  (url) =>
    url.href === 'https://github.com/login/oauth/access_token' ? json({ access_token: 'gh-user-token' }) : undefined,
  (url) => (url.href === 'https://api.github.com/user' ? json({ id: githubUserId }) : undefined),
]

const makeApp = (routes: Route[], now = NOW) => {
  const githubCalls: string[] = []
  const fetcher = fakeFetch(routes, githubCalls)
  const app = createApp({ fetcher, now: () => now, audit: () => undefined })
  return { app, githubCalls }
}

const exchangeCode = async (app: ReturnType<typeof createApp>) => {
  const authorize = await app.request(
    `${BASE}/authorize?response_type=code&client_id=x&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=abc`,
    {},
    testEnv,
  )
  const pendingState = new URL(authorize.headers.get('location') ?? '').searchParams.get('state') ?? ''
  const callback = await app.request(
    `${BASE}/oauth/github/callback?code=gh-code&state=${encodeURIComponent(pendingState)}`,
    {},
    testEnv,
  )
  const code = new URL(callback.headers.get('location') ?? '').searchParams.get('code') ?? ''
  const token = await app.request(
    `${BASE}/token`,
    {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: REDIRECT }),
    },
    testEnv,
  )
  return (await token.json()) as { access_token: string; refresh_token?: string; expires_in: number }
}

const refresh = (app: ReturnType<typeof createApp>, refreshToken: string) =>
  app.request(
    `${BASE}/token`,
    {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    },
    testEnv,
  )

describe('refresh tokens', () => {
  it('issues a 30-day refresh token with the first access token', async () => {
    const { app } = makeApp(githubRoutes(4242))
    const grant = await exchangeCode(app)
    expect(grant.refresh_token).toBeTruthy()
    expect(grant.expires_in).toBe(3600)
  })

  it('renews an expired access token with no sign-in page and rotates the refresh token', async () => {
    const { app: signInApp } = makeApp(githubRoutes(4242), NOW)
    const grant = await exchangeCode(signInApp)
    const refreshToken = grant.refresh_token ?? ''

    const later = NOW + 2 * 3600
    const { app, githubCalls } = makeApp([], later)
    const response = await refresh(app, refreshToken)
    expect(response.status).toBe(200)
    const renewed = (await response.json()) as { access_token: string; refresh_token: string; expires_in: number }
    expect(renewed.access_token).not.toBe(grant.access_token)
    expect(renewed.expires_in).toBe(3600)
    expect(renewed.refresh_token).toBeTruthy()
    expect(renewed.refresh_token).not.toBe(refreshToken)
    expect(githubCalls).toEqual([])
  })

  it('refuses a refresh token once it has expired', async () => {
    const { app: signInApp } = makeApp(githubRoutes(4242), NOW)
    const grant = await exchangeCode(signInApp)
    const { app } = makeApp([], NOW + THIRTY_DAYS + 1)
    const response = await refresh(app, grant.refresh_token ?? '')
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe('invalid_grant')
  })

  it('refuses a refresh token that belongs to a non-owner account', async () => {
    const forged = await signPayload(
      { kind: 'refresh', exp: NOW + THIRTY_DAYS, sub: '7' },
      testEnv.TOKEN_SECRET,
    )
    const { app } = makeApp([], NOW)
    const response = await refresh(app, forged)
    expect(response.status).toBe(400)
  })

  it('refuses an access token presented as a refresh token, and the reverse', async () => {
    const { app: signInApp } = makeApp(githubRoutes(4242), NOW)
    const grant = await exchangeCode(signInApp)
    const { app } = makeApp([], NOW)
    const asRefresh = await refresh(app, grant.access_token)
    expect(asRefresh.status).toBe(400)
    const asAccess = await app.request(
      `${BASE}/mcp`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${grant.refresh_token ?? ''}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      },
      testEnv,
    )
    expect(asAccess.status).toBe(401)
  })
})
