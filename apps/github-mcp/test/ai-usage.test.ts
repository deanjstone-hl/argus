import { describe, expect, it } from 'vitest'
import { buildRegistry, type ToolContext } from '../src/tools.ts'
import { formatSydney, summarizeAiUsage, type WatchtowerCheck } from '../src/ai-usage.ts'
import { fakeFetch, json, testEnv, type Route } from './helpers.ts'

const NOW_MS = Date.parse('2026-12-27T01:00:00Z')
const FRESH = '2026-12-27T00:58:00Z'
const STALE = '2026-12-26T23:00:00Z'

const claudeWindow = (checkedAt: string, detail: Record<string, unknown>, status = 'healthy'): WatchtowerCheck => ({
  service_key: 'claude-window',
  host: 'multi',
  status,
  detail,
  checked_at: checkedAt,
})

const aiUsage = (checkedAt: string, hosts: Array<Record<string, unknown>>): WatchtowerCheck => ({
  service_key: 'ai-usage',
  host: 'multi',
  status: 'healthy',
  detail: { totalTokens: 1000, totalCost: 2.5, hosts },
  checked_at: checkedAt,
})

describe('summarizeAiUsage', () => {
  it('reports the 5-hour and 7-day windows with percent and reset time', () => {
    const lines = summarizeAiUsage(
      [
        claudeWindow(FRESH, {
          source: 'oauth-usage',
          fiveHour: { utilization: 37, resetsAt: '2026-12-27T04:00:00Z' },
          sevenDay: { utilization: 61, resetsAt: '2027-01-02T00:00:00Z' },
        }),
      ],
      NOW_MS,
    )
    expect(lines.join('\n')).toContain('Claude 5-hour: 37% used, resets')
    expect(lines.join('\n')).toContain('Claude 7-day: 61% used, resets')
    expect(lines.join('\n')).toContain('read')
  })

  it('marks a stale reading as stale and never shows it as zero', () => {
    const lines = summarizeAiUsage(
      [claudeWindow(STALE, { fiveHour: { utilization: 0, resetsAt: null } })],
      NOW_MS,
    )
    const text = lines.join('\n')
    expect(text).toContain('stale')
    expect(text).toContain('read')
  })

  it('says a missing figure is missing, not zero', () => {
    const text = summarizeAiUsage([], NOW_MS).join('\n')
    expect(text).toContain('Claude 5-hour: no reading')
    expect(text).toContain('Claude 7-day: no reading')
    expect(text).not.toContain('0% used')
  })

  it('shows the collector error when the window is absent', () => {
    const text = summarizeAiUsage(
      [claudeWindow(FRESH, { error: 'usage endpoint returned 429' }, 'unreachable')],
      NOW_MS,
    ).join('\n')
    expect(text).toContain('usage endpoint returned 429')
    expect(text).not.toContain('0% used')
  })

  it('reports each ccusage host, and an unreachable host without a zero total', () => {
    const text = summarizeAiUsage(
      [
        aiUsage(FRESH, [
          { name: 'homelab', status: 'healthy', totalTokens: 5000, totalCost: 1.25, latestPeriod: '2026-12-26' },
          { name: 'laptop', status: 'unreachable', totalTokens: 0, totalCost: 0, latestPeriod: null, error: 'down' },
        ]),
      ],
      NOW_MS,
    ).join('\n')
    expect(text).toContain('homelab: 5000 tokens, $1.25')
    expect(text).toContain('laptop: unreachable')
    expect(text).not.toContain('laptop: 0 tokens')
  })
})

describe('formatSydney', () => {
  it('formats an ISO time in Australia/Sydney with the zone label', () => {
    expect(formatSydney('2026-12-27T00:58:00Z')).toBe('27 Dec 2026, 11:58 AEDT')
  })
})

describe('ai_plan_usage tool', () => {
  const routesFor = (checks: WatchtowerCheck[]): Route[] => [
    (url, init) =>
      url.pathname === '/watchtower/checks' && (init?.headers as Record<string, string>)?.authorization === 'Bearer read-token'
        ? json(checks)
        : undefined,
  ]

  const contextWith = (env: Partial<typeof testEnv>, routes: Route[]): ToolContext => ({
    env: { ...testEnv, ...env },
    fetcher: fakeFetch(routes),
    nowSeconds: NOW_MS / 1000,
  })

  it('is registered as a read-only tool', () => {
    expect(buildRegistry().get('ai_plan_usage')?.tier).toBe('read-only')
  })

  it('reads the watchtower checks with the read token and reports the windows', async () => {
    const tool = buildRegistry().get('ai_plan_usage')
    const result = await tool!.run(
      {},
      contextWith(
        { WATCHTOWER_API_URL: 'https://api.test', WATCHTOWER_READ_TOKEN: 'read-token' },
        routesFor([
          claudeWindow(FRESH, {
            fiveHour: { utilization: 12, resetsAt: '2026-12-27T04:00:00Z' },
            sevenDay: { utilization: 40, resetsAt: '2027-01-02T00:00:00Z' },
          }),
          aiUsage(FRESH, []),
        ]),
      ),
    )
    expect(result.text).toContain('Claude 5-hour: 12% used')
    expect(result.partial).toBe(false)
  })

  it('refuses clearly when the watchtower URL is not configured', async () => {
    const tool = buildRegistry().get('ai_plan_usage')
    await expect(tool!.run({}, contextWith({}, routesFor([])))).rejects.toThrow('WATCHTOWER_API_URL is not set')
  })

  it('says the read failed rather than reporting zero', async () => {
    const tool = buildRegistry().get('ai_plan_usage')
    await expect(
      tool!.run(
        {},
        contextWith({ WATCHTOWER_API_URL: 'https://api.test', WATCHTOWER_READ_TOKEN: 'wrong' }, routesFor([])),
      ),
    ).rejects.toThrow('watchtower returned 599')
  })
})
