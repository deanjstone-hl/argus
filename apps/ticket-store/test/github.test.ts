import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { fileTicket, type IssueCreator } from '../src/github.js'
import { readTicket, writeTicket } from '../src/store.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ticket-file-'))
  await writeTicket(dir, {
    ticket: {
      id: 'file-me-dddddd',
      title: 'File me',
      repo: 'deanjstone/argus',
      type: 'bug',
      state: 'open',
      created: '2026-12-14',
      pinned: false,
      held: false,
      unblocks: [],
      blocked_by: [],
    },
    body: 'Details.',
    extra: {},
  })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('fileTicket', () => {
  it('creates the GitHub issue and writes its URL back into the file', async () => {
    const calls: Array<{ repo: string; title: string; body: string }> = []
    const creator: IssueCreator = async (input) => {
      calls.push(input)
      return 'https://github.com/deanjstone/argus/issues/999'
    }

    const url = await fileTicket({ ticketDir: dir, id: 'file-me-dddddd', create: creator })

    expect(url).toBe('https://github.com/deanjstone/argus/issues/999')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.title).toBe('File me')
    expect(calls[0]?.body).toContain('Details.')
    const reloaded = await readTicket(dir, 'file-me-dddddd')
    expect(reloaded.ticket.issue).toBe('https://github.com/deanjstone/argus/issues/999')
    expect(reloaded.ticket.state).toBe('filed')
  })

  it('does not file a second time when the ticket already has an issue URL', async () => {
    const creator: IssueCreator = async () => {
      throw new Error('should not be called')
    }
    await fileTicket({
      ticketDir: dir,
      id: 'file-me-dddddd',
      create: async () => 'https://github.com/deanjstone/argus/issues/1',
    })
    const url = await fileTicket({ ticketDir: dir, id: 'file-me-dddddd', create: creator })
    expect(url).toBe('https://github.com/deanjstone/argus/issues/1')
  })

  it('leaves the file unchanged when GitHub refuses the create', async () => {
    const before = await readFile(join(dir, 'file-me-dddddd.md'), 'utf8')
    await expect(
      fileTicket({
        ticketDir: dir,
        id: 'file-me-dddddd',
        create: async () => {
          throw new Error('quota exhausted')
        },
      }),
    ).rejects.toThrow(/quota exhausted/)
    expect(await readFile(join(dir, 'file-me-dddddd.md'), 'utf8')).toBe(before)
  })

  it('does not overwrite the file on a corrupt read', async () => {
    await writeFile(join(dir, 'broken-eeeeee.md'), 'no front matter')
    await expect(
      fileTicket({ ticketDir: dir, id: 'broken-eeeeee', create: async () => 'x' }),
    ).rejects.toThrow()
  })
})
