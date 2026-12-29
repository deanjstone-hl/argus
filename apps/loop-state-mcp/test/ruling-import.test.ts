import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { world } from './helpers.js'

// Issue 456: a bulk import of settled rulings from a file. Each `action: record` entry goes through the
// same checks as ruling_record. A source already held changes nothing, so a second import records nothing.

const DIRECTION_THREAD = 'thread-direction-0001'
const AFK_THREAD = 'thread-afk-0001'
const ISSUE = 'deanjstone-hl/argus#409'
const KNOWN_SOURCE = 'https://github.com/deanjstone-hl/argus/issues/409#issuecomment-1'

const readEntries = (): Record<string, unknown>[] =>
  readFileSync(join(import.meta.dirname, 'fixtures', 'rulings-import.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)

async function importer() {
  const w = world({ leases: { afk: AFK_THREAD, direction: DIRECTION_THREAD } })
  const direction = await w.as('direction', DIRECTION_THREAD)
  const afk = await w.as('afk', AFK_THREAD)
  return { direction, afk }
}

describe('bulk ruling import (issue 456)', () => {
  it('imports the record entries, skips other actions, and a lookup finds a known entry', async () => {
    const { direction, afk } = await importer()
    const result = await direction.ok('ruling_import', { caller_thread_id: DIRECTION_THREAD, entries: readEntries() })
    expect(result).toMatchObject({ recorded: 2, unchanged: 0, skipped: 1, refused: [] })

    const found = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(found.status).toBe('match')
    expect(found.matches).toContainEqual(expect.objectContaining({ match: 'exact', source_link: KNOWN_SOURCE }))
  })

  it('a second import records nothing', async () => {
    const { direction } = await importer()
    await direction.ok('ruling_import', { caller_thread_id: DIRECTION_THREAD, entries: readEntries() })
    const again = await direction.ok('ruling_import', { caller_thread_id: DIRECTION_THREAD, entries: readEntries() })
    expect(again).toMatchObject({ recorded: 0, unchanged: 2, skipped: 1, refused: [] })
  })

  it('refuses an entry that fails ruling_record checks and still imports the rest', async () => {
    const { direction } = await importer()
    const entries = [
      ...readEntries(),
      { action: 'record', scope: { kind: 'global' }, question: 'Bad link?', ruling: 'No.', source_link: 'http://insecure.example/x' },
    ]
    const result = await direction.ok('ruling_import', { caller_thread_id: DIRECTION_THREAD, entries })
    expect(result).toMatchObject({ recorded: 2, refused: [{ index: 3 }] })
  })

  it('is refused to the afk role, which holds no ruling_record right', async () => {
    const { afk } = await importer()
    const refused = await afk.call('ruling_import', { caller_thread_id: AFK_THREAD, entries: readEntries() })
    expect(refused.isError).toBe(true)
  })
})
