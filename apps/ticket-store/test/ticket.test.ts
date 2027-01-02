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

  it('writes a fixed-format header that round-trips byte-for-byte without wrapping or block-list drift (argus#297)', () => {
    const longTitle =
      'fix: a long ticket title that exceeds eighty characters so yaml stringify would otherwise wrap it across two lines'
    const input = {
      ticket: {
        id: 'long-title-a1b2c3',
        title: longTitle,
        repo: 'deanjstone-hl/argus',
        type: 'bug' as const,
        state: 'open' as const,
        created: '2026-12-30',
        pinned: false,
        held: false,
        unblocks: ['other-a1b2c3', 'third-d4e5f6'],
        blocked_by: ['dep-112233'],
      },
      body: 'Body text.\n',
      extra: {},
    }

    const first = serializeTicket(input)
    expect(first).toContain(`title: "${longTitle}"\n`)
    expect(first).toContain('unblocks: [other-a1b2c3, third-d4e5f6]\n')
    expect(first).toContain('blocked_by: [dep-112233]\n')

    const reparsed = parseTicket(first)
    expect(reparsed.ticket).toEqual(input.ticket)
    expect(serializeTicket(reparsed)).toBe(first)

    const filed = serializeTicket({
      ...reparsed,
      ticket: {
        ...reparsed.ticket,
        state: 'filed',
        issue: 'https://github.com/deanjstone-hl/argus/issues/297',
      },
    })
    expect(serializeTicket(parseTicket(filed))).toBe(filed)
    // Only state changed and issue was added; every other header line is unchanged.
    const firstHeader = first.split('\n---\n')[0]!.split('\n')
    const filedHeader = filed.split('\n---\n')[0]!.split('\n')
    expect(filedHeader).toEqual([
      ...firstHeader.map((line) => (line === 'state: open' ? 'state: filed' : line)),
      'issue: https://github.com/deanjstone-hl/argus/issues/297',
    ])
  })

  it('round-trips edge-case YAML values, nested extra data, commas in lists and special keys', () => {
    const input = {
      ticket: {
        id: 'edge-cases-a1b2c3',
        title: '0x1A',
        repo: 'deanjstone-hl/argus',
        type: 'bug' as const,
        state: 'open' as const,
        created: '2026-12-30',
        pinned: false,
        held: false,
        unblocks: ['a, b', 'c]d'],
        blocked_by: [],
      },
      body: 'Body.\n',
      extra: {
        nested_lists: [[1, 2], [3]],
        nested_objects: [{ a: { x: 1 } }],
        'a: b': 'special key value',
      },
    }

    const text = serializeTicket(input)
    const reparsed = parseTicket(text)
    expect(reparsed.ticket).toEqual(input.ticket)
    expect(reparsed.extra).toEqual(input.extra)
    expect(serializeTicket(reparsed)).toBe(text)
  })
})
