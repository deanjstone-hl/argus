import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { newTicketId, readTicket, listTickets, writeTicket } from '../src/store.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ticket-store-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('newTicketId', () => {
  it('builds a slug plus a random suffix so two offline hosts cannot collide', () => {
    const first = newTicketId('Fix the login redirect')
    const second = newTicketId('Fix the login redirect')
    expect(first).toMatch(/^fix-the-login-redirect-[a-z0-9]{6}$/)
    expect(second).not.toBe(first)
  })
})

describe('store files', () => {
  it('writes a ticket file and reads it back', async () => {
    await writeTicket(dir, {
      ticket: {
        id: 'add-cache-q1w2e3',
        title: 'Add cache',
        repo: 'deanjstone/argus',
        type: 'feat',
        state: 'open',
        created: '2026-12-14',
        pinned: false,
        held: false,
        unblocks: [],
        blocked_by: [],
      },
      body: 'Why it matters.',
      extra: {},
    })
    const loaded = await readTicket(dir, 'add-cache-q1w2e3')
    expect(loaded.ticket.title).toBe('Add cache')
    expect(loaded.body.trim()).toBe('Why it matters.')
  })

  it('lists every .md ticket file and skips the rest', async () => {
    await writeFile(join(dir, 'notes.txt'), 'ignore me')
    await writeTicket(dir, {
      ticket: {
        id: 'one-aaaaaa',
        title: 'One',
        repo: 'deanjstone/argus',
        type: 'bug',
        state: 'open',
        created: '2026-12-14',
        pinned: false,
        held: false,
        unblocks: [],
        blocked_by: [],
      },
      body: '',
      extra: {},
    })
    const tickets = await listTickets(dir)
    expect(tickets.map((entry) => entry.ticket.id)).toEqual(['one-aaaaaa'])
  })

  it('stores the file under the id as its name', async () => {
    await writeTicket(dir, {
      ticket: {
        id: 'named-bbbbbb',
        title: 'Named',
        repo: 'deanjstone/argus',
        type: 'bug',
        state: 'open',
        created: '2026-12-14',
        pinned: false,
        held: false,
        unblocks: [],
        blocked_by: [],
      },
      body: '',
      extra: {},
    })
    const raw = await readFile(join(dir, 'named-bbbbbb.md'), 'utf8')
    expect(raw.startsWith('---\n')).toBe(true)
  })
})
