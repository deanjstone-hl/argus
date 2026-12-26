import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createApp } from '../src/worker.ts'
import { signPayload } from '../src/auth.ts'
import { registerTool, buildRegistry, type ToolDefinition } from '../src/tools.ts'
import { truncateOutput } from '../src/truncate.ts'
import { fakeFetch, installationRoutes, json, testEnv, type Route } from './helpers.ts'

const NOW = 1_800_000_000
const BASE = 'https://connector.test'
const VERIFIER = 'verifier-value-that-is-long-enough-1234567890'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'

const githubRoutes = (githubUserId: number): Route[] => [
  (url) =>
    url.href === 'https://github.com/login/oauth/access_token' ? json({ access_token: 'gh-user-token' }) : undefined,
  (url) => (url.href === 'https://api.github.com/user' ? json({ id: githubUserId }) : undefined),
]

const makeApp = (routes: Route[]) => {
  const audits: Array<{ tool: string; result: string }> = []
  const app = createApp({
    fetcher: fakeFetch([...routes]),
    now: () => NOW,
    audit: (entry) => audits.push(entry),
  })
  return { app, audits }
}

const signIn = async (app: ReturnType<typeof createApp>, githubUserId: number) => {
  const authorize = await app.request(
    `${BASE}/authorize?response_type=code&client_id=x&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=abc`,
    {},
    testEnv,
  )
  const githubLocation = new URL(authorize.headers.get('location') ?? '')
  const pendingState = githubLocation.searchParams.get('state') ?? ''
  const callback = await app.request(
    `${BASE}/oauth/github/callback?code=gh-code&state=${encodeURIComponent(pendingState)}`,
    {},
    testEnv,
  )
  return { callback, githubUserId }
}

const obtainAccessToken = async (app: ReturnType<typeof createApp>): Promise<string> => {
  const { callback } = await signIn(app, 4242)
  const redirect = new URL(callback.headers.get('location') ?? '')
  const code = redirect.searchParams.get('code') ?? ''
  const token = await app.request(
    `${BASE}/token`,
    {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: REDIRECT }),
    },
    testEnv,
  )
  const body = (await token.json()) as { access_token: string }
  return body.access_token
}

const rpc = (app: ReturnType<typeof createApp>, token: string | null, body: unknown) =>
  app.request(
    `${BASE}/mcp`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    },
    testEnv,
  )

describe('sign-in (OAuth 2.1 with PKCE)', () => {
  it('refuses a GitHub account that is not the owner', async () => {
    const { app } = makeApp(githubRoutes(7))
    const { callback } = await signIn(app, 7)
    expect(callback.status).toBe(403)
    expect(callback.headers.get('location')).toBeNull()
  })

  it('issues an access token to the owner, and the token works on /mcp', async () => {
    const { app } = makeApp([...githubRoutes(4242), ...installationRoutes])
    const token = await obtainAccessToken(app)
    expect(token).toBeTruthy()
    const reply = await rpc(app, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(reply.status).toBe(200)
  })

  it('refuses /mcp with no token', async () => {
    const { app } = makeApp(installationRoutes)
    const reply = await rpc(app, null, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(reply.status).toBe(401)
  })

  it('refuses /mcp with a tampered token', async () => {
    const { app } = makeApp([...githubRoutes(4242), ...installationRoutes])
    const token = await obtainAccessToken(app)
    const tampered = `${token.slice(0, -2)}AA`
    const reply = await rpc(app, tampered, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(reply.status).toBe(401)
  })

  it('refuses /mcp with a valid token that names another account', async () => {
    const { app } = makeApp(installationRoutes)
    const otherToken = await signPayload({ kind: 'access', exp: NOW + 60, sub: '1' }, testEnv.TOKEN_SECRET)
    const reply = await rpc(app, otherToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(reply.status).toBe(401)
  })

  it('refuses a token exchange with the wrong PKCE verifier', async () => {
    const { app } = makeApp([...githubRoutes(4242), ...installationRoutes])
    const { callback } = await signIn(app, 4242)
    const code = new URL(callback.headers.get('location') ?? '').searchParams.get('code') ?? ''
    const reply = await app.request(
      `${BASE}/token`,
      {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: 'wrong', redirect_uri: REDIRECT }),
      },
      testEnv,
    )
    expect(reply.status).toBe(400)
  })
})

describe('tools over /mcp', () => {
  it('lists the nine read-only tools', async () => {
    const { app } = makeApp([...githubRoutes(4242), ...installationRoutes])
    const token = await obtainAccessToken(app)
    const reply = await rpc(app, token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const body = (await reply.json()) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } }
    expect(body.result.tools.map((tool) => tool.name).sort()).toEqual(
      ['code_search', 'glossary_terms', 'vault_search', 'ai_plan_usage', 'hub_status', 'read_file', 'recent_commits', 'list_repos', 'repo_tree'].sort(),
    )
    expect(body.result.tools.every((tool) => tool.annotations.readOnlyHint)).toBe(true)
  })

  it('list_repos covers both installs and hides archived repos by default', async () => {
    const { app, audits } = makeApp([...githubRoutes(4242), ...installationRoutes])
    const token = await obtainAccessToken(app)
    const reply = await rpc(app, token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_repos', arguments: {} },
    })
    const body = (await reply.json()) as { result: { content: Array<{ text: string }> } }
    const text = body.result.content[0]?.text ?? ''
    expect(text).toContain('deanjstone-hl/argus')
    expect(text).toContain('deanjstone/notes')
    expect(text).not.toContain('deanjstone-hl/old')
    expect(audits).toContainEqual({ tool: 'list_repos', tier: 'read-only', result: 'ok' })
  })

  it('read_file decodes base64 content for the owner repo', async () => {
    const content = Buffer.from('hello from the repo\n').toString('base64')
    const routes: Route[] = [
      ...githubRoutes(4242),
      ...installationRoutes,
      (url) =>
        url.pathname === '/repos/deanjstone-hl/argus/contents/README.md'
          ? json({ type: 'file', encoding: 'base64', content, size: 20 })
          : undefined,
    ]
    const { app } = makeApp(routes)
    const token = await obtainAccessToken(app)
    const reply = await rpc(app, token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'read_file', arguments: { repo: 'deanjstone-hl/argus', path: 'README.md' } },
    })
    const body = (await reply.json()) as { result: { content: Array<{ text: string }> } }
    expect(body.result.content[0]?.text).toBe('hello from the repo\n')
  })

  it('rejects a path that climbs out of the repo', async () => {
    const { app } = makeApp([...githubRoutes(4242), ...installationRoutes])
    const token = await obtainAccessToken(app)
    const reply = await rpc(app, token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'read_file', arguments: { repo: 'deanjstone-hl/argus', path: '../secrets' } },
    })
    const body = (await reply.json()) as { result: { isError: boolean } }
    expect(body.result.isError).toBe(true)
  })
})

describe('tool registry and output', () => {
  const fakeTool = (tier: string): ToolDefinition => ({
    name: 'write_thing',
    tier: tier as ToolDefinition['tier'],
    description: 'x',
    inputSchema: {},
    run: async () => ({ text: '', partial: false }),
  })

  it('refuses to register a tool outside the read-only tier', () => {
    const registry = new Map<string, ToolDefinition>()
    expect(() => registerTool(registry, fakeTool('routine'))).toThrow(/only the read-only tier/)
    expect(() => registerTool(registry, fakeTool('guarded'))).toThrow(/only the read-only tier/)
    expect(() => registerTool(registry, fakeTool('admin'))).toThrow(/no valid tier/)
    expect(registry.size).toBe(0)
  })

  it('builds the registry with only read-only tools', () => {
    const registry = buildRegistry()
    expect([...registry.values()].every((tool) => tool.tier === 'read-only')).toBe(true)
  })

  it('marks long output as truncated', () => {
    const text = truncateOutput('a'.repeat(100), 10)
    expect(text.startsWith('a'.repeat(10))).toBe(true)
    expect(text).toContain('[truncated: showing 10 of 100 characters]')
    expect(truncateOutput('short', 10)).toBe('short')
  })
})
