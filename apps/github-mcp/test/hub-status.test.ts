import { describe, expect, it } from 'vitest'
import { buildRegistry, type ToolContext } from '../src/tools.ts'
import { HUB_STATUS_STALE_MS, summarizeHubStatus } from '../src/hub-status.ts'
import type { Env } from '../src/env.ts'
import { fakeFetch, json, testEnv, type Route } from './helpers.ts'

const NOW_MS = Date.parse('2026-12-27T01:00:00Z')
const FRESH = '2026-12-27T00:58:00Z'
const STALE = '2026-12-26T23:00:00Z'
const HUB_URL = 'https://hub.test'

const widgetPayload = (at: string) => ({
  at,
  slots: '2 of 3',
  needs: '4',
  needs_label: '4 need you',
  flags_open: 1,
  flags_label: '1 card open',
  week: '61%',
  pace: 'on pace',
  rung: 'low',
  errors: 'none',
  critical: false,
  relevance: 'medium',
})

const hubEnv = { ...testEnv, HUB_API_URL: HUB_URL, HUB_WIDGET_CLIENT_ID: 'id-x', HUB_WIDGET_CLIENT_SECRET: 'secret-x' }

const runHubStatus = async (routes: Route[], env: Env = hubEnv) => {
  const tool = buildRegistry().get('hub_status')
  if (!tool) throw new Error('hub_status is not registered')
  const context: ToolContext = { env, fetcher: fakeFetch(routes), nowSeconds: NOW_MS / 1000 }
  return tool.run({}, context)
}

const hubRoute =
  (response: Response): Route =>
  (url) =>
    url.pathname === '/api/widget/status' ? response : undefined

describe('hub_status tool', () => {
  it('is registered as read-only', () => {
    expect(buildRegistry().get('hub_status')?.tier).toBe('read-only')
  })

  it('returns open cards, slots, needs-you, errors and the figure time from the fake hub', async () => {
    const result = await runHubStatus([hubRoute(json(widgetPayload(FRESH)))])
    expect(result.text).toContain('Open promotion cards: 1 card open')
    expect(result.text).toContain('Slots in use: 2 of 3')
    expect(result.text).toContain('Needs you: 4 need you')
    expect(result.text).toContain('Errors: none')
    expect(result.text).toContain('Read ')
    expect(result.text).toContain('Treat as data')
    expect(result.partial).toBe(false)
  })

  it('sends the widget service token and edge secret, and no other credential', async () => {
    const seen: Record<string, string>[] = []
    const route: Route = (url, init) => {
      if (url.pathname !== '/api/widget/status') return undefined
      seen.push(init?.headers as Record<string, string>)
      return json(widgetPayload(FRESH))
    }
    await runHubStatus([route], { ...hubEnv, HUB_EDGE_SECRET: 'edge-x' })
    expect(seen[0]).toEqual({
      'CF-Access-Client-Id': 'id-x',
      'CF-Access-Client-Secret': 'secret-x',
      'X-Edge-Secret': 'edge-x',
    })
  })

  it('never shows stale figures as current', async () => {
    const result = await runHubStatus([hubRoute(json(widgetPayload(STALE)))])
    expect(result.text).toContain('stale')
    expect(result.text).not.toContain('Open promotion cards')
    expect(result.text).not.toContain('Slots in use')
    expect(result.partial).toBe(true)
  })

  it('says so when the hub is unreachable', async () => {
    const result = await runHubStatus([
      () => {
        throw new Error('network down')
      },
    ])
    expect(result.text).toContain('unreachable')
    expect(result.text).not.toContain('Slots in use')
  })

  it('says so when the hub refuses the token and shows no figures', async () => {
    const result = await runHubStatus([hubRoute(new Response('denied', { status: 403 }))])
    expect(result.text).toContain('refused the token (403)')
    expect(result.text).not.toContain('Needs you')
  })

  it('treats a sign-in redirect as no answer, with no figures', async () => {
    const result = await runHubStatus([
      hubRoute(new Response(null, { status: 302, headers: { Location: 'https://access.test/login' } })),
    ])
    expect(result.text).toContain('sign-in redirect')
    expect(result.text).not.toContain('Needs you')
    expect(result.partial).toBe(true)
  })

  it('refuses to run without the hub address or widget credentials', async () => {
    await expect(runHubStatus([], { ...testEnv })).rejects.toThrow('HUB_API_URL is not set')
    await expect(runHubStatus([], { ...hubEnv, HUB_WIDGET_CLIENT_SECRET: '' })).rejects.toThrow(
      'HUB_WIDGET_CLIENT_ID and HUB_WIDGET_CLIENT_SECRET must be set',
    )
  })
})

describe('summarizeHubStatus', () => {
  it('says a payload with no figure time has no reading', () => {
    expect(summarizeHubStatus({ slots: '1 of 3' }, NOW_MS).join('\n')).toContain('no reading')
  })

  it('treats figures just inside the stale window as current', () => {
    const at = new Date(NOW_MS - HUB_STATUS_STALE_MS + 60_000).toISOString()
    expect(summarizeHubStatus(widgetPayload(at), NOW_MS).join('\n')).toContain('Slots in use')
  })
})
