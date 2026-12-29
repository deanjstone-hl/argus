import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { openIndex, rebuildIndex } from '../src/index-db.js'
import { rankTicketFiles } from '../src/rank.js'
import { listTickets, readTicket, setTicketNeedsOwner, writeTicket } from '../src/store.js'
import { parseNeedsOwnerValue, parseTicket, serializeTicket, TicketError } from '../src/ticket.js'

const execFileAsync = promisify(execFile)
const NOW = new Date('2026-12-29T00:00:00Z')
const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const TSX = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx')

const PLAIN_TICKET = `---
id: wait-on-owner-a1b2c3
title: Ask the owner about the deploy
repo: deanjstone/argus
type: feat
state: open
created: 2026-12-29
pinned: false
held: false
blocked_by: []
unblocks: []
---

Body text.
`

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ticket-needs-owner-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('needs_owner in the ticket file', () => {
  it('reads a true mark and keeps it through a rewrite', () => {
    const marked = PLAIN_TICKET.replace('unblocks: []', 'unblocks: []\nneeds_owner: true')
    const file = parseTicket(marked)
    expect(file.ticket.needs_owner).toBe(true)
    const rewritten = parseTicket(serializeTicket(file))
    expect(rewritten.ticket.needs_owner).toBe(true)
    expect(rewritten.extra).toEqual({})
  })

  it('reads a ticket without the mark as not waiting, and writes no key for it', () => {
    const file = parseTicket(PLAIN_TICKET)
    expect(file.ticket.needs_owner).toBeUndefined()
    expect(serializeTicket(file)).not.toContain('needs_owner')
  })

  it('refuses a value that is not true or false', () => {
    const bad = PLAIN_TICKET.replace('unblocks: []', 'unblocks: []\nneeds_owner: maybe')
    expect(() => parseTicket(bad)).toThrow(TicketError)
  })
})

describe('parseNeedsOwnerValue', () => {
  it('accepts true and false and refuses anything else', () => {
    expect(parseNeedsOwnerValue('true')).toBe(true)
    expect(parseNeedsOwnerValue('false')).toBe(false)
    expect(() => parseNeedsOwnerValue('yes')).toThrow(TicketError)
  })
})

describe('setTicketNeedsOwner', () => {
  it('sets the mark, then clears it, in the ticket file', async () => {
    await writeTicket(dir, parseTicket(PLAIN_TICKET))
    await setTicketNeedsOwner(dir, 'wait-on-owner-a1b2c3', true)
    expect((await readTicket(dir, 'wait-on-owner-a1b2c3')).ticket.needs_owner).toBe(true)
    await setTicketNeedsOwner(dir, 'wait-on-owner-a1b2c3', false)
    expect((await readTicket(dir, 'wait-on-owner-a1b2c3')).ticket.needs_owner).toBeUndefined()
  })
})

describe('the mark in the JSON other tools read', () => {
  it('shows needs_owner in the ranked record, false when unmarked', async () => {
    await writeTicket(dir, parseTicket(PLAIN_TICKET.replace('unblocks: []', 'unblocks: []\nneeds_owner: true')))
    const files = await listTickets(dir)
    const [waiting] = rankTicketFiles(files, { ticketDir: dir, now: NOW })
    expect(waiting?.needs_owner).toBe(true)
  })

  it('carries the mark into the index rows', async () => {
    await writeTicket(dir, parseTicket(PLAIN_TICKET.replace('unblocks: []', 'unblocks: []\nneeds_owner: true')))
    const dbPath = join(dir, 'index.db')
    await rebuildIndex({ ticketDir: dir, dbPath, now: NOW })
    const index = openIndex(dbPath)
    try {
      expect(index.rank()[0]?.needs_owner).toBe(true)
    } finally {
      index.close()
    }
  })

  it('sets and clears the mark from the command line, and ranks show it', async () => {
    await writeTicket(dir, parseTicket(PLAIN_TICKET))
    await execFileAsync(TSX, [CLI, 'needs-owner', 'wait-on-owner-a1b2c3', 'true', '--dir', dir])
    const { stdout: marked } = await execFileAsync(TSX, [CLI, 'rank', '--dir', dir, '--json'])
    expect(JSON.parse(marked)[0].needs_owner).toBe(true)

    await execFileAsync(TSX, [CLI, 'needs-owner', 'wait-on-owner-a1b2c3', 'false', '--dir', dir])
    const { stdout: cleared } = await execFileAsync(TSX, [CLI, 'rank', '--dir', dir, '--json'])
    expect(JSON.parse(cleared)[0].needs_owner).toBe(false)
  })

  it('refuses a command-line value that is not true or false', async () => {
    await writeTicket(dir, parseTicket(PLAIN_TICKET))
    await expect(
      execFileAsync(TSX, [CLI, 'needs-owner', 'wait-on-owner-a1b2c3', 'yes', '--dir', dir]),
    ).rejects.toMatchObject({ code: 1 })
  })
})
