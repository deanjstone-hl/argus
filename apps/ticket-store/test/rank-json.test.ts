import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { rankTicketFiles, type RankedTicketRecord } from '../src/rank.js'
import { writeTicket } from '../src/store.js'
import type { TicketFile } from '../src/ticket.js'

const execFileAsync = promisify(execFile)
const NOW = new Date('2026-12-16T00:00:00Z')
const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')
const TSX = join(import.meta.dirname, '..', 'node_modules', '.bin', 'tsx')

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ticket-rank-json-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('rankTicketFiles and ticket rank --json', () => {
  it('returns machine-readable records with id, repo, issue URL, issue_ref, slot_key and briefing fields', () => {
    const files: TicketFile[] = [
      {
        ticket: {
          id: 'store-only-aaaaaa',
          title: 'Fix store-only bug',
          repo: 'deanjstone/argus',
          type: 'bug',
          state: 'open',
          created: '2026-12-09',
          pinned: true,
          held: false,
          unblocks: ['next-cccccc'],
          blocked_by: [],
          parent: 'map-000000',
        },
        body: '\nReproduce on startup.\n',
        extra: { labels: ['mode:afk', 'wave:w1'] },
      },
      {
        ticket: {
          id: 'linked-bbbbbb',
          title: 'Security fix on GitHub',
          repo: 'deanjstone/argus',
          type: 'security',
          state: 'filed',
          created: '2026-12-16',
          pinned: false,
          held: false,
          unblocks: [],
          blocked_by: [],
          issue: 'https://github.com/deanjstone/argus/issues/42',
        },
        body: '\nRotate token.\n',
        extra: {},
      },
    ]

    const ranked = rankTicketFiles(files, { ticketDir: dir, now: NOW })
    expect(ranked).toHaveLength(2)

    expect(ranked[0]).toMatchObject({
      position: 1,
      id: 'store-only-aaaaaa',
      slot_key: 'ticket:store-only-aaaaaa',
      title: 'Fix store-only bug',
      repo: 'deanjstone/argus',
      type: 'bug',
      state: 'open',
      pinned: true,
      issue: null,
      issue_ref: null,
      file: join(dir, 'store-only-aaaaaa.md'),
      body: 'Reproduce on startup.',
      parent: 'map-000000',
      unblocks: ['next-cccccc'],
      blocked_by: [],
      extra: { labels: ['mode:afk', 'wave:w1'] },
    })

    expect(ranked[1]).toMatchObject({
      position: 2,
      id: 'linked-bbbbbb',
      slot_key: 'deanjstone/argus#42',
      title: 'Security fix on GitHub',
      repo: 'deanjstone/argus',
      type: 'security',
      state: 'filed',
      issue: 'https://github.com/deanjstone/argus/issues/42',
      issue_ref: 'deanjstone/argus#42',
      file: join(dir, 'linked-bbbbbb.md'),
      body: 'Rotate token.',
      parent: null,
    })
  })

  it('ticket rank --json emits valid JSON from the CLI and respects --running-bugs and --running-repo', async () => {
    await writeTicket(dir, {
      ticket: {
        id: 'bug-aaaaaa',
        title: 'A bug',
        repo: 'example/busy',
        type: 'bug',
        state: 'open',
        created: '2026-12-16',
        pinned: false,
        held: false,
        unblocks: [],
        blocked_by: [],
      },
      body: 'Bug body.',
      extra: {},
    })
    await writeTicket(dir, {
      ticket: {
        id: 'dev-busy-bbbbbb',
        title: 'Dev on busy repo',
        repo: 'example/busy',
        type: 'dev',
        state: 'open',
        created: '2026-12-16',
        pinned: false,
        held: false,
        unblocks: [],
        blocked_by: [],
      },
      body: 'Busy body.',
      extra: {},
    })
    await writeTicket(dir, {
      ticket: {
        id: 'dev-free-cccccc',
        title: 'Dev on free repo',
        repo: 'example/free',
        type: 'dev',
        state: 'filed',
        created: '2026-12-16',
        pinned: false,
        held: false,
        unblocks: [],
        blocked_by: [],
        issue: 'https://github.com/example/free/issues/9',
      },
      body: 'Free body.',
      extra: { labels: ['mode:afk'] },
    })

    const { stdout } = await execFileAsync(TSX, [
      CLI,
      'rank',
      '--dir',
      dir,
      '--json',
      '--running-bugs',
      '1',
      '--running-repo',
      'example/busy',
    ])
    const rows = JSON.parse(stdout) as RankedTicketRecord[]
    expect(rows.map((row) => row.id)).toEqual(['dev-free-cccccc', 'dev-busy-bbbbbb'])
    expect(rows[0]).toMatchObject({
      position: 1,
      id: 'dev-free-cccccc',
      repo: 'example/free',
      issue: 'https://github.com/example/free/issues/9',
      issue_ref: 'example/free#9',
      slot_key: 'example/free#9',
      body: 'Free body.',
      extra: { labels: ['mode:afk'] },
    })
    expect(rows[1]).toMatchObject({
      position: 2,
      id: 'dev-busy-bbbbbb',
      repo: 'example/busy',
      issue: null,
      issue_ref: null,
      slot_key: 'ticket:dev-busy-bbbbbb',
      body: 'Busy body.',
    })
  })

  it('ticket rank --json prints an empty JSON array when nothing is pickable', async () => {
    const { stdout } = await execFileAsync(TSX, [CLI, 'rank', '--dir', dir, '--json'])
    expect(JSON.parse(stdout)).toEqual([])
  })
})
