import { describe, expect, it } from 'vitest'

import { MAX_RECORD_BYTES, parseTicket, serializeTicket, TicketError } from '../src/ticket.js'

const SAMPLE = `---
id: fix-login-a1b2c3
title: Fix login redirect
repo: deanjstone/argus
type: bug
state: open
created: 2026-12-01
pinned: false
held: false
blocked_by: []
unblocks: [other-x9y8z7]
owner_note: keep me
---

Body text.
`

describe('parseTicket', () => {
  it('reads the front matter and body', () => {
    const { ticket, body } = parseTicket(SAMPLE)
    expect(ticket.id).toBe('fix-login-a1b2c3')
    expect(ticket.type).toBe('bug')
    expect(ticket.unblocks).toEqual(['other-x9y8z7'])
    expect(body.trim()).toBe('Body text.')
  })

  it('rejects a file with no front matter', () => {
    expect(() => parseTicket('no front matter here')).toThrow(TicketError)
  })

  it('rejects an unknown type', () => {
    expect(() => parseTicket(SAMPLE.replace('type: bug', 'type: wave'))).toThrow(/type/)
  })

  it('rejects a missing id', () => {
    expect(() => parseTicket(SAMPLE.replace('id: fix-login-a1b2c3\n', ''))).toThrow(/id/)
  })
})

describe('serializeTicket', () => {
  it('keeps unknown front matter keys on rewrite', () => {
    const { ticket, body, extra } = parseTicket(SAMPLE)
    const text = serializeTicket({ ticket: { ...ticket, pinned: true }, body, extra })
    expect(text).toContain('owner_note: keep me')
    expect(text).toContain('pinned: true')
    expect(parseTicket(text).extra).toEqual({ owner_note: 'keep me' })
  })

  it('accepts a 93 KB ticket with its full comment thread', () => {
    const { ticket } = parseTicket(SAMPLE)
    const body = 'x'.repeat(93 * 1024)
    expect(() => serializeTicket({ ticket, body, extra: {} })).not.toThrow()
  })

  it('accepts a 150637-byte ticket (config#1294, the largest in the import)', () => {
    const { ticket } = parseTicket(SAMPLE)
    const body = 'x'.repeat(150637)
    expect(() => serializeTicket({ ticket, body, extra: {} })).not.toThrow()
  })

  it('refuses a record over the 256 KB limit', () => {
    const { ticket } = parseTicket(SAMPLE)
    const huge = 'x'.repeat(MAX_RECORD_BYTES + 1)
    expect(() => serializeTicket({ ticket, body: huge, extra: {} })).toThrow(/256 KB/)
  })
})
