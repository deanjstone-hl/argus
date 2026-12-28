import { describe, expect, it } from 'vitest'

import { AFK_THREAD, AQUILA_THREAD, text, world } from './helpers.js'

// fix: the five direction-role writes that checked no caller are refused from any thread but the
// direction lease holder (or, for owner-chat tools, the registered owner chat). Before this, a
// direction session on any thread could record a child, add an away note, report an outage or
// record a ruling, because none of the five named its caller.

const STRAY = 'thread-stray-unregistered'
const SOURCE = 'https://github.com/deanjstone-hl/argus/issues/439'

const RULING = {
  scope: { kind: 'global' as const },
  question: 'Who may write loop-state?',
  ruling: 'Only the lease holder.',
  source_link: SOURCE,
}

const writes: Array<{ tool: string; args: Record<string, unknown> }> = [
  { tool: 'child_start', args: { thread_id: 'thread-child-0001', purpose: 'verify a check' } },
  { tool: 'away_note', args: { text: 'a line while the owner is away' } },
  { tool: 'outage_observe', args: { stalled: true, reason: 'afk tick silent' } },
  { tool: 'ruling_record', args: RULING },
  { tool: 'slot_unpark', args: { issue: 'deanjstone-hl/argus#439', note: 'answer relayed' } },
]

describe('direction writes name and check their caller (issue 439)', () => {
  for (const { tool, args } of writes) {
    it(`${tool} is refused from an unregistered thread that names no caller`, async () => {
      const { as } = world()
      const stray = await as('direction', STRAY)
      const result = await stray.call(tool, args)
      expect(result.isError).toBe(true)
      expect(text(result)).toMatch(/direction lease/)
      expect(text(result)).toContain(AQUILA_THREAD)
    })

    it(`${tool} is refused when an unregistered thread names itself as caller`, async () => {
      const { as } = world()
      const stray = await as('direction', STRAY)
      const result = await stray.call(tool, { ...args, caller_thread_id: STRAY })
      expect(result.isError).toBe(true)
      expect(text(result)).toMatch(/direction lease/)
    })
  }

  it('the registered lease holder still records a child, an away note, an outage and a ruling', async () => {
    const { as } = world()
    const aquila = await as('direction', AQUILA_THREAD)
    const child = await aquila.call('child_start', { thread_id: 'thread-child-0002', purpose: 'verify a check' })
    expect(child.isError).toBeFalsy()
    const note = await aquila.call('away_note', { text: 'holder line' })
    expect(note.isError).toBeFalsy()
    const outage = await aquila.call('outage_observe', { stalled: true, reason: 'afk tick silent' })
    expect(outage.isError).toBeFalsy()
    const ruling = await aquila.call('ruling_record', RULING)
    expect(ruling.isError).toBeFalsy()
  })

  it('slot_unpark reaches the slot check for the holder, not the lease refusal', async () => {
    const { as } = world()
    const aquila = await as('direction', AQUILA_THREAD)
    const result = await aquila.call('slot_unpark', { issue: 'deanjstone-hl/argus#439' })
    expect(text(result)).not.toMatch(/direction lease/)
  })

  it('the afk lease holder cannot make these direction writes', async () => {
    const { as } = world()
    const afk = await as('afk', AFK_THREAD)
    expect(await afk.tools()).not.toContain('away_note')
  })
})
