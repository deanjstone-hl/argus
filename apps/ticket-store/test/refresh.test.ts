import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const TSX = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx')

import {
  createGhIssueStateFetcher,
  refreshTickets,
  type IssueLookupResult,
  type IssueStateFetcher,
} from '../src/github.js'
import { parseIssueRef } from '../src/issue-ref.js'
import { readTicket, writeTicket } from '../src/store.js'
import type { Ticket } from '../src/ticket.js'

let dir: string

const put = async (
  overrides: Partial<Ticket> & { id: string },
  extra: Record<string, unknown> = {},
  body = 'Body text.',
) => {
  await writeTicket(dir, {
    ticket: {
      title: overrides.id,
      repo: 'deanjstone/argus',
      type: 'bug',
      state: 'open',
      created: '2026-12-14',
      pinned: false,
      held: false,
      unblocks: [],
      blocked_by: [],
      ...overrides,
    },
    body,
    extra,
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ticket-refresh-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('refreshTickets', () => {
  it('reopens a closed ticket when GitHub says the issue is open, preserving body and unknown front matter', async () => {
    await put(
      {
        id: 'reopened-aaaaaa',
        state: 'closed',
        issue: 'https://github.com/deanjstone/argus/issues/10',
      },
      { labels: ['wave:w1', 'mode:afk'], owner_note: 'keep' },
      'Original body.',
    )

    const fetcher: IssueStateFetcher = async () =>
      new Map<string, IssueLookupResult | Error>([
        ['deanjstone/argus#10', { state: 'open', url: 'https://github.com/deanjstone/argus/issues/10' }],
      ])

    const result = await refreshTickets({ ticketDir: dir, fetchStates: fetcher })
    expect(result).toEqual({
      checked: 1,
      skipped: 0,
      updated: [
        {
          id: 'reopened-aaaaaa',
          issue: 'https://github.com/deanjstone/argus/issues/10',
          from: 'closed',
          to: 'open',
        },
      ],
      errors: [],
    })

    const reloaded = await readTicket(dir, 'reopened-aaaaaa')
    expect(reloaded.ticket.state).toBe('open')
    expect(reloaded.ticket.issue).toBe('https://github.com/deanjstone/argus/issues/10')
    expect(reloaded.extra).toEqual({ labels: ['wave:w1', 'mode:afk'], owner_note: 'keep' })
    expect(reloaded.body.trim()).toBe('Original body.')
  })

  it('closes open and filed tickets when GitHub says closed, leaves unchanged ones untouched, and skips store-only tickets', async () => {
    await put({
      id: 'open-now-closed-111111',
      state: 'open',
      issue: 'https://github.com/deanjstone/argus/issues/11',
    })
    await put({
      id: 'filed-now-closed-222222',
      state: 'filed',
      issue: 'https://github.com/deanjstone/argus/issues/12',
    })
    await put({
      id: 'still-filed-333333',
      state: 'filed',
      issue: 'https://github.com/deanjstone/argus/issues/13',
    })
    await put({
      id: 'still-closed-444444',
      state: 'closed',
      issue: 'https://github.com/deanjstone/argus/issues/14',
    })
    await put({ id: 'store-only-555555', state: 'open' })

    const filedBefore = await readFile(join(dir, 'still-filed-333333.md'), 'utf8')
    const storeBefore = await readFile(join(dir, 'store-only-555555.md'), 'utf8')

    const seenKeys: string[] = []
    const fetcher: IssueStateFetcher = async (refs) => {
      seenKeys.push(...refs.map((r) => r.key))
      return new Map<string, IssueLookupResult | Error>([
        ['deanjstone/argus#11', { state: 'closed' }],
        ['deanjstone/argus#12', { state: 'closed' }],
        ['deanjstone/argus#13', { state: 'open' }],
        ['deanjstone/argus#14', { state: 'closed' }],
      ])
    }

    const result = await refreshTickets({ ticketDir: dir, fetchStates: fetcher })
    expect(seenKeys.sort()).toEqual([
      'deanjstone/argus#11',
      'deanjstone/argus#12',
      'deanjstone/argus#13',
      'deanjstone/argus#14',
    ])
    expect(result.checked).toBe(4)
    expect(result.skipped).toBe(1)
    expect(result.errors).toEqual([])
    expect(result.updated).toEqual([
      {
        id: 'filed-now-closed-222222',
        issue: 'https://github.com/deanjstone/argus/issues/12',
        from: 'filed',
        to: 'closed',
      },
      {
        id: 'open-now-closed-111111',
        issue: 'https://github.com/deanjstone/argus/issues/11',
        from: 'open',
        to: 'closed',
      },
    ])

    expect((await readTicket(dir, 'open-now-closed-111111')).ticket.state).toBe('closed')
    expect((await readTicket(dir, 'filed-now-closed-222222')).ticket.state).toBe('closed')
    expect((await readTicket(dir, 'still-filed-333333')).ticket.state).toBe('filed')
    expect(await readFile(join(dir, 'still-filed-333333.md'), 'utf8')).toBe(filedBefore)
    expect(await readFile(join(dir, 'store-only-555555.md'), 'utf8')).toBe(storeBefore)
  })

  it('supports dryRun without modifying any files', async () => {
    await put({
      id: 'reopened-dry-aaaaaa',
      state: 'closed',
      issue: 'https://github.com/deanjstone/argus/issues/20',
    })
    const before = await readFile(join(dir, 'reopened-dry-aaaaaa.md'), 'utf8')

    const result = await refreshTickets({
      ticketDir: dir,
      dryRun: true,
      fetchStates: async () => new Map([['deanjstone/argus#20', { state: 'open' }]]),
    })
    expect(result.updated).toHaveLength(1)
    expect(await readFile(join(dir, 'reopened-dry-aaaaaa.md'), 'utf8')).toBe(before)
  })

  it('reports per-ticket lookup errors and malformed URLs without modifying affected files', async () => {
    await put({
      id: 'missing-aaaaaa',
      state: 'closed',
      issue: 'https://github.com/deanjstone/argus/issues/404',
    })
    await put({
      id: 'bad-url-bbbbbb',
      state: 'open',
      issue: 'https://example.com/not-github/1',
    })
    await put({
      id: 'good-cccccc',
      state: 'closed',
      issue: 'https://github.com/deanjstone/argus/issues/21',
    })

    const result = await refreshTickets({
      ticketDir: dir,
      fetchStates: async () =>
        new Map<string, IssueLookupResult | Error>([
          ['deanjstone/argus#404', new Error('Could not resolve to an Issue')],
          ['deanjstone/argus#21', { state: 'open' }],
        ]),
    })

    expect(result.checked).toBe(1)
    expect(result.updated.map((u) => u.id)).toEqual(['good-cccccc'])
    expect(result.errors).toEqual([
      { id: 'bad-url-bbbbbb', issue: 'https://example.com/not-github/1', error: 'not a valid GitHub issue URL' },
      {
        id: 'missing-aaaaaa',
        issue: 'https://github.com/deanjstone/argus/issues/404',
        error: 'Could not resolve to an Issue',
      },
    ])
    expect((await readTicket(dir, 'missing-aaaaaa')).ticket.state).toBe('closed')
    expect((await readTicket(dir, 'good-cccccc')).ticket.state).toBe('open')
  })

  it('updates the issue URL when GitHub reports a transferred issue', async () => {
    await put({
      id: 'moved-aaaaaa',
      state: 'closed',
      issue: 'https://github.com/deanjstone/argus/issues/5',
    })

    const result = await refreshTickets({
      ticketDir: dir,
      fetchStates: async () =>
        new Map([
          [
            'deanjstone/argus#5',
            { state: 'open', url: 'https://github.com/deanjstone-hl/argus/issues/50' },
          ],
        ]),
    })

    expect(result.updated).toEqual([
      {
        id: 'moved-aaaaaa',
        issue: 'https://github.com/deanjstone-hl/argus/issues/50',
        from: 'closed',
        to: 'open',
      },
    ])
    const reloaded = await readTicket(dir, 'moved-aaaaaa')
    expect(reloaded.ticket.issue).toBe('https://github.com/deanjstone-hl/argus/issues/50')
    expect(reloaded.ticket.state).toBe('open')
  })
})

describe('createGhIssueStateFetcher', () => {
  it('batches queries and parses open, closed and partial-error GraphQL responses', async () => {
    const queries: string[] = []
    const fetcher = createGhIssueStateFetcher(async (query) => {
      queries.push(query)
      if (queries.length === 1) {
        return JSON.stringify({
          data: {
            i0: { issue: { state: 'OPEN', url: 'https://github.com/deanjstone/argus/issues/1' } },
            i1: { issue: null },
          },
          errors: [{ path: ['i1', 'issue'], message: 'Could not resolve to an Issue with the number of 2.' }],
        })
      }
      return JSON.stringify({
        data: {
          i0: { issue: { state: 'CLOSED', url: 'https://github.com/deanjstone/argus/issues/3' } },
        },
      })
    }, 2)

    const refs = [
      parseIssueRef('deanjstone/argus#1')!,
      parseIssueRef('deanjstone/argus#2')!,
      parseIssueRef('deanjstone/argus#3')!,
    ]
    const results = await fetcher(refs)
    expect(queries).toHaveLength(2)
    expect(results.get('deanjstone/argus#1')).toEqual({
      state: 'open',
      url: 'https://github.com/deanjstone/argus/issues/1',
    })
    expect(results.get('deanjstone/argus#2')).toBeInstanceOf(Error)
    expect((results.get('deanjstone/argus#2') as Error).message).toMatch(/Could not resolve/)
    expect(results.get('deanjstone/argus#3')).toEqual({
      state: 'closed',
      url: 'https://github.com/deanjstone/argus/issues/3',
    })
  })
})

describe('ticket refresh CLI', () => {
  it('runs cleanly with --json on a store-only folder without calling GitHub', async () => {
    await put({ id: 'store-only-aaaaaa', state: 'open' })
    const { stdout } = await execFileAsync(TSX, [CLI, 'refresh', '--dir', dir, '--json'])
    expect(JSON.parse(stdout)).toEqual({
      checked: 0,
      skipped: 1,
      updated: [],
      errors: [],
    })
  })
})
