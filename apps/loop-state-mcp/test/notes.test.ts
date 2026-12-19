import { describe, expect, it } from 'vitest'

import { world } from './helpers.js'
import { base } from './ladder-world.js'

/**
 * `notes` on status_tick: lines a tick reports that are not errors (a hold, a wait reason).
 * They are stored and read back beside `errors`, carried forward by a quiet tick, and
 * never counted as the errors a homelab drain hand-off reads (argus#310).
 */

describe('status_tick notes', () => {
  it('stores notes beside errors and reads them back from status_read', async () => {
    const { as } = world()
    const afk = await as('afk')

    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      errors: [],
      notes: ['held: deanjstone/argus#12 waiting on the owner', 'wait: CI on deanjstone/argus#40'],
    })

    const status = await afk.ok('status_read')
    expect(status.notes).toEqual(['held: deanjstone/argus#12 waiting on the owner', 'wait: CI on deanjstone/argus#40'])
    expect(status.errors).toEqual([])
  })

  it('records no notes when the tick omits them', async () => {
    const { as } = world()
    const afk = await as('afk')

    await afk.ok('status_tick', { ...base, slot_cap: 2, notes: ['wait: a slot'] })
    await afk.ok('status_tick', { ...base, slot_cap: 2 })

    expect((await afk.ok('status_read')).notes).toEqual([])
  })

  it('carries notes forward on a quiet tick that omits them', async () => {
    const { as } = world()
    const afk = await as('afk')

    await afk.ok('status_tick', { ...base, slot_cap: 2, notes: ['held: owner decision pending'] })
    await afk.ok('tick_gate', { ...base, slot_cap: 2 })

    expect((await afk.ok('status_read')).notes).toEqual(['held: owner decision pending'])
  })

  it('keeps hold and wait reasons out of errors', async () => {
    const { as } = world()
    const afk = await as('afk')

    await afk.ok('status_tick', { ...base, slot_cap: 2, notes: ['wait: homelab drain paused'] })

    const status = await afk.ok('status_read')
    expect(status.errors).toEqual([])
    expect(status.notes).toEqual(['wait: homelab drain paused'])
  })
})
