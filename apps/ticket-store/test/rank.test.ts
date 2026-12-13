import { describe, expect, it } from 'vitest'

import { rankTickets } from '../src/rank.js'
import type { Ticket } from '../src/ticket.js'

const NOW = new Date('2026-12-14T00:00:00Z')

const ticket = (id: string, overrides: Partial<Ticket> = {}): Ticket => ({
  id,
  title: id,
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

describe('rankTickets', () => {
  it('puts pinned tickets first, then by score, highest first', () => {
    const ranked = rankTickets(
      [ticket('sec', { type: 'security' }), ticket('pinned-dev', { pinned: true }), ticket('bug', { type: 'bug' })],
      NOW,
    )
    expect(ranked.map((entry) => entry.ticket.id)).toEqual(['pinned-dev', 'sec', 'bug'])
  })

  it('leaves held tickets out', () => {
    const ranked = rankTickets([ticket('held-sec', { type: 'security', held: true }), ticket('plain')], NOW)
    expect(ranked.map((entry) => entry.ticket.id)).toEqual(['plain'])
  })

  it('leaves out tickets that are not open', () => {
    const ranked = rankTickets([ticket('done', { state: 'closed' }), ticket('live')], NOW)
    expect(ranked.map((entry) => entry.ticket.id)).toEqual(['live'])
  })

  it('leaves out tickets blocked by an open ticket', () => {
    const ranked = rankTickets(
      [ticket('blocked', { blocked_by: ['live'], type: 'security' }), ticket('live')],
      NOW,
    )
    expect(ranked.map((entry) => entry.ticket.id)).toEqual(['live'])
  })

  it('attaches the per-ticket breakdown to every entry', () => {
    const [first] = rankTickets([ticket('bug', { type: 'bug' })], NOW)
    expect(first?.score).toBe(20)
    expect(first?.breakdown.find((line) => line.factor === 'bug')?.points).toBe(20)
  })

  it('keeps a bug ticket out of the pick while a bug is already running', () => {
    const ranked = rankTickets(
      [ticket('bug-a', { type: 'bug' }), ticket('dev-b')],
      NOW,
      { runningBugs: 1, runningRepos: [] },
    )
    expect(ranked.map((entry) => entry.ticket.id)).toEqual(['dev-b'])
  })

  it('puts a repo with no running worker ahead of equal scores', () => {
    const ranked = rankTickets(
      [ticket('busy', { repo: 'deanjstone/busy' }), ticket('free', { repo: 'deanjstone/free' })],
      NOW,
      { runningBugs: 0, runningRepos: ['deanjstone/busy'] },
    )
    expect(ranked.map((entry) => entry.ticket.id)).toEqual(['free', 'busy'])
  })
})
