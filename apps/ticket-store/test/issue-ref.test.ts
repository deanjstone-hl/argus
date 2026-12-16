import { describe, expect, it } from 'vitest'

import {
  findTicketByIssue,
  matchesGithubIssue,
  parseIssueRef,
  parseIssueUrl,
  ticketIssueRef,
  ticketSlotKey,
} from '../src/issue-ref.js'
import type { Ticket, TicketFile } from '../src/ticket.js'

const makeTicket = (id: string, issue?: string): Ticket => ({
  id,
  title: id,
  repo: 'deanjstone/argus',
  type: 'dev',
  state: issue ? 'filed' : 'open',
  created: '2026-12-14',
  pinned: false,
  held: false,
  unblocks: [],
  blocked_by: [],
  ...(issue !== undefined ? { issue } : {}),
})

const makeFile = (id: string, issue?: string): TicketFile => ({
  ticket: makeTicket(id, issue),
  body: 'Body.',
  extra: {},
})

describe('parseIssueUrl and parseIssueRef', () => {
  it('parses a standard GitHub issue URL, including trailing slash and fragment', () => {
    expect(parseIssueUrl('https://github.com/deanjstone-hl/argus/issues/289')).toEqual({
      owner: 'deanjstone-hl',
      repo: 'argus',
      number: 289,
      ref: 'deanjstone-hl/argus#289',
      key: 'deanjstone-hl/argus#289',
      url: 'https://github.com/deanjstone-hl/argus/issues/289',
    })
    expect(parseIssueUrl('https://github.com/DeanJStone/Argus/issues/42/#issuecomment-99')).toEqual({
      owner: 'DeanJStone',
      repo: 'Argus',
      number: 42,
      ref: 'DeanJStone/Argus#42',
      key: 'deanjstone/argus#42',
      url: 'https://github.com/DeanJStone/Argus/issues/42',
    })
  })

  it('rejects PR URLs, zero issue numbers, and non-GitHub URLs', () => {
    expect(parseIssueUrl('https://github.com/deanjstone/argus/pull/10')).toBeNull()
    expect(parseIssueUrl('https://github.com/deanjstone/argus/issues/0')).toBeNull()
    expect(parseIssueUrl('https://example.com/deanjstone/argus/issues/10')).toBeNull()
    expect(parseIssueUrl('deanjstone/argus#10')).toBeNull()
  })

  it('parseIssueRef accepts both owner/repo#number and GitHub URLs', () => {
    expect(parseIssueRef('deanjstone/argus#701')).toMatchObject({
      ref: 'deanjstone/argus#701',
      key: 'deanjstone/argus#701',
      url: 'https://github.com/deanjstone/argus/issues/701',
    })
    expect(parseIssueRef('https://github.com/deanjstone/argus/issues/701')).toMatchObject({
      ref: 'deanjstone/argus#701',
      key: 'deanjstone/argus#701',
    })
    expect(parseIssueRef('not-a-ref')).toBeNull()
  })
})

describe('ticket matching and slot keys', () => {
  it('computes issue_ref and slot_key for filed and store-only tickets', () => {
    const filed = makeTicket('fix-a-111111', 'https://github.com/deanjstone-hl/argus/issues/289')
    const storeOnly = makeTicket('fix-b-222222')

    expect(ticketIssueRef(filed)).toBe('deanjstone-hl/argus#289')
    expect(ticketSlotKey(filed)).toBe('deanjstone-hl/argus#289')

    expect(ticketIssueRef(storeOnly)).toBeNull()
    expect(ticketSlotKey(storeOnly)).toBe('ticket:fix-b-222222')
  })

  it('matches a ticket with an issue URL to the same GitHub issue by URL or owner/repo#N, case-insensitively', () => {
    const filed = makeTicket('fix-a-111111', 'https://github.com/DeanJStone/Argus/issues/42')
    const storeOnly = makeTicket('fix-b-222222')

    expect(matchesGithubIssue(filed, 'deanjstone/argus#42')).toBe(true)
    expect(matchesGithubIssue(filed, 'https://github.com/deanjstone/argus/issues/42')).toBe(true)
    expect(matchesGithubIssue(filed, 'deanjstone/argus#43')).toBe(false)
    expect(matchesGithubIssue(storeOnly, 'deanjstone/argus#42')).toBe(false)
  })

  it('findTicketByIssue locates the matching ticket file so a picker takes it once', () => {
    const files = [
      makeFile('store-only-aaaaaa'),
      makeFile('linked-bbbbbb', 'https://github.com/deanjstone-hl/argus/issues/289'),
    ]
    expect(findTicketByIssue(files, 'deanjstone-hl/argus#289')?.ticket.id).toBe('linked-bbbbbb')
    expect(findTicketByIssue(files, 'https://github.com/deanjstone-hl/argus/issues/289')?.ticket.id).toBe('linked-bbbbbb')
    expect(findTicketByIssue(files, 'deanjstone-hl/argus#999')).toBeUndefined()
  })
})
