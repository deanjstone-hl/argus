import { describe, expect, it } from 'vitest'

import { scoreTicket, WEIGHTS } from '../src/score.js'
import type { Ticket } from '../src/ticket.js'

const NOW = new Date('2026-12-14T00:00:00Z')

const baseTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
  id: 'fix-login-a1b2c3',
  title: 'Fix login',
  repo: 'deanjstone/argus',
  type: 'dev',
  state: 'open',
  created: '2026-12-14',
  pinned: false,
  held: false,
  unblocks: [],
  blocked_by: [],
  ...overrides,
})

describe('scoreTicket', () => {
  it('scores a plain dev ticket created today at zero with a breakdown line per factor', () => {
    const result = scoreTicket(baseTicket(), NOW)
    expect(result.score).toBe(0)
    expect(result.breakdown.map((line) => line.factor)).toEqual([
      'efficiency',
      'security',
      'bug',
      'portfolio',
      'started_map',
      'unblocks',
      'age',
    ])
    expect(result.breakdown.every((line) => line.points === 0)).toBe(true)
  })

  it('adds the security weight for a security ticket', () => {
    const result = scoreTicket(baseTicket({ type: 'security' }), NOW)
    expect(result.score).toBe(WEIGHTS.security)
  })

  it('adds the bug weight for a bug ticket', () => {
    expect(scoreTicket(baseTicket({ type: 'bug' }), NOW).score).toBe(WEIGHTS.bug)
  })

  it('counts efficiency only when the ticket carries a measured saves line', () => {
    const withoutSaving = scoreTicket(baseTicket({ type: 'efficiency' }), NOW)
    expect(withoutSaving.score).toBe(0)

    const withSaving = scoreTicket(
      baseTicket({
        type: 'efficiency',
        saves: { resource: 'GitHub GraphQL calls per day', today: 900, expected: 200, source: 'gh api rate_limit log' },
      }),
      NOW,
    )
    expect(withSaving.score).toBe(WEIGHTS.efficiency)
    expect(withSaving.breakdown.find((line) => line.factor === 'efficiency')?.points).toBe(WEIGHTS.efficiency)
  })

  it('adds portfolio and started-map weights when set', () => {
    const result = scoreTicket(baseTicket({ portfolio: true, part_of_started_map: true }), NOW)
    expect(result.score).toBe(WEIGHTS.portfolio + WEIGHTS.started_map)
  })

  it('gives 3 points per unblocked ticket, capped at 15', () => {
    expect(scoreTicket(baseTicket({ unblocks: ['a', 'b'] }), NOW).score).toBe(6)
    expect(scoreTicket(baseTicket({ unblocks: ['a', 'b', 'c', 'd', 'e', 'f'] }), NOW).score).toBe(WEIGHTS.unblocks_max)
  })

  it('gives 1 point per whole week of age, capped at 10', () => {
    expect(scoreTicket(baseTicket({ created: '2026-12-01' }), NOW).score).toBe(1)
    expect(scoreTicket(baseTicket({ created: '2026-10-01' }), NOW).score).toBe(WEIGHTS.age_max)
  })

  it('sums every factor for a ticket that hits all of them', () => {
    const result = scoreTicket(
      baseTicket({
        type: 'security',
        portfolio: true,
        part_of_started_map: true,
        unblocks: ['a', 'b', 'c', 'd', 'e', 'f'],
        created: '2026-10-01',
      }),
      NOW,
    )
    expect(result.score).toBe(30 + 15 + 10 + 15 + 10)
  })
})
