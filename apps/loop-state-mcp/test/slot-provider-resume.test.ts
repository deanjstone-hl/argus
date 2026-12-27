import { describe, expect, it } from 'vitest'

import { text, world } from './helpers.js'

/**
 * argus#239: a worker resumed in its own thread on another provider leaves the slot on the first one,
 * because slot_start refuses a running slot and no other write takes a provider.
 */
describe('a running slot takes its worker\'s new provider', () => {
  it('updates provider when the same thread starts again on another provider', async () => {
    const afk = await world().as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone-hl/argus#239', thread_id: 'worker-1', provider: 'claude' })
    const resumed = await afk.ok('slot_start', { issue: 'deanjstone-hl/argus#239', thread_id: 'worker-1', provider: 'codex' })
    expect(resumed.slot).toEqual(expect.objectContaining({ state: 'running', provider: 'codex' }))
    const listed = await afk.ok('slot_list', { full: true })
    expect(listed.slots).toEqual([expect.objectContaining({ issue: 'deanjstone-hl/argus#239', provider: 'codex' })])
  })

  it('still refuses a second thread on a running slot', async () => {
    const afk = await world().as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone-hl/argus#239', thread_id: 'worker-1', provider: 'claude' })
    const again = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#239', thread_id: 'worker-2', provider: 'codex' })
    expect(again.isError).toBe(true)
    expect(text(again)).toMatch(/already holds a running slot/)
  })

  it('leaves provider alone when a same-thread start names none', async () => {
    const afk = await world().as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone-hl/argus#239', thread_id: 'worker-1', provider: 'claude' })
    const again = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#239', thread_id: 'worker-1' })
    expect(again.isError).toBe(true)
    expect(text(again)).toMatch(/already holds a running slot/)
  })
})
