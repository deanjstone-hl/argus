import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { openIndex, rebuildIndex } from '../src/index-db.js'
import { writeTicket } from '../src/store.js'
import type { Ticket } from '../src/ticket.js'

const NOW = new Date('2026-12-14T00:00:00Z')

let dir: string
let dbPath: string

const put = async (overrides: Partial<Ticket>) => {
  await writeTicket(dir, {
    ticket: {
      id: 'x',
      title: 'x',
      repo: 'deanjstone/argus',
      type: 'dev',
      state: 'open',
      created: '2026-12-14',
      pinned: false,
      held: false,
      unblocks: [],
      blocked_by: [],
      ...overrides,
    },
    body: '',
    extra: {},
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ticket-index-'))
  dbPath = join(dir, 'index.db')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('rebuildIndex', () => {
  it('rebuilds the ranked index from the files alone', async () => {
    await put({ id: 'sec-aaaaaa', type: 'security' })
    await put({ id: 'bug-bbbbbb', type: 'bug' })
    await rebuildIndex({ ticketDir: dir, dbPath, now: NOW })

    const index = openIndex(dbPath)
    try {
      expect(index.rank().map((row) => row.id)).toEqual(['sec-aaaaaa', 'bug-bbbbbb'])
      expect(JSON.parse(index.rank()[0]!.breakdown).find((line: { factor: string }) => line.factor === 'security').points).toBe(30)
    } finally {
      index.close()
    }
  })

  it('throws away the old index on rebuild, so a deleted file leaves no row', async () => {
    await put({ id: 'gone-cccccc' })
    await rebuildIndex({ ticketDir: dir, dbPath, now: NOW })
    await rm(join(dir, 'gone-cccccc.md'))
    await rebuildIndex({ ticketDir: dir, dbPath, now: NOW })

    const index = openIndex(dbPath)
    try {
      expect(index.rank()).toEqual([])
    } finally {
      index.close()
    }
  })

  it('stores issue URL, issue_ref and slot_key for both filed and store-only tickets', async () => {
    await put({ id: 'filed-aaaaaa', type: 'security', state: 'filed', issue: 'https://github.com/deanjstone/argus/issues/42' })
    await put({ id: 'store-bbbbbb', type: 'bug' })
    await rebuildIndex({ ticketDir: dir, dbPath, now: NOW })

    const index = openIndex(dbPath)
    try {
      const rows = index.rank()
      expect(rows[0]).toMatchObject({
        id: 'filed-aaaaaa',
        issue: 'https://github.com/deanjstone/argus/issues/42',
        issue_ref: 'deanjstone/argus#42',
        slot_key: 'deanjstone/argus#42',
      })
      expect(rows[1]).toMatchObject({
        id: 'store-bbbbbb',
        issue: null,
        issue_ref: null,
        slot_key: 'ticket:store-bbbbbb',
      })
    } finally {
      index.close()
    }
  })
})
