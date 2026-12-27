import { describe, expect, it } from 'vitest'

import { AFK_THREAD, AQUILA_THREAD, text, world } from './helpers.js'

/** Issue 415: one call opens a tick. Each role gets its own gate and reads only what its token already reads. */
const SLOT_KEYS = ['host', 'issue', 'pr', 'state', 'thread_id']
const afkTick = { thread_id: AFK_THREAD, directives_version: 'v1', needs_owner: [] }
const aquilaTick = { thread_id: AQUILA_THREAD, directives_version: 'v1', needs_owner: [] }

describe('tick_open (issue 415)', () => {
  it('is offered to the afk and direction roles and nothing else', async () => {
    const { as } = world()
    expect(await (await as('afk')).tools()).toContain('tick_open')
    expect(await (await as('direction')).tools()).toContain('tick_open')
    expect(await (await as('worker')).tools()).not.toContain('tick_open')
  })

  it('returns the afk gate, both leases and compact slots, and no ledger fields the afk token cannot read', async () => {
    const { as } = world()
    const afk = await as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone/argus#701', thread_id: 'worker-1' })

    const reply = await afk.ok('tick_open', afkTick)

    expect(reply).toMatchObject({ changed: true, reasons: ['first_tick'], recorded: false, holds_lease: true, lease_holder: AFK_THREAD })
    expect(reply.leases.afk.thread_id).toBe(AFK_THREAD)
    expect(reply.leases.direction.thread_id).toBe(AQUILA_THREAD)
    expect(reply.slots).toHaveLength(1)
    for (const slot of reply.slots) expect(Object.keys(slot).sort()).toEqual(SLOT_KEYS)
    expect(reply).not.toHaveProperty('children')
    expect(reply).not.toHaveProperty('outage')
  })

  it('returns the direction gate with the open children and the outage state', async () => {
    const { as } = world()
    const aquila = await as('direction')
    await aquila.ok('child_start', { thread_id: 'child-1', purpose: 'review', issue: 'deanjstone/argus#701' })

    const reply = await aquila.ok('tick_open', aquilaTick)

    expect(reply.holds_lease).toBe(true)
    expect(reply.children.map((child: { thread_id: string }) => child.thread_id)).toEqual(['child-1'])
    expect(reply).toHaveProperty('outage', null)
  })

  it('records a quiet tick itself, so the next tick_open is the only call the quiet tick needs', async () => {
    const { as } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', afkTick)

    expect(await afk.ok('tick_open', afkTick)).toMatchObject({ changed: false, recorded: true })
    expect((await afk.ok('status_read')).last_tick_at).not.toBeNull()
  })

  it('never shortens a refusal: a bad argument is an error with its full message', async () => {
    const { as } = world()
    const afk = await as('afk')

    const result = await afk.call('tick_open', { ...afkTick, directives_version: '' })

    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/directives_version/)
  })

  it('keeps a reply small with many slots: compact rows, not full slot records', async () => {
    const { as } = world()
    const afk = await as('afk')
    for (let number = 1; number <= 40; number += 1) {
      await afk.ok('slot_start', { issue: `deanjstone/argus#${1000 + number}`, thread_id: `worker-${number}`, host: 'wsl2' }).catch(() => undefined)
    }
    const { slots: fullSlots } = await afk.ok('slot_list', { full: true })

    const reply = await afk.call('tick_open', afkTick)
    const replyText = text(reply)

    expect(fullSlots.length).toBeGreaterThan(1)
    expect(replyText.length).toBeLessThan(JSON.stringify(fullSlots).length)
    expect(replyText.length / Math.max(1, JSON.parse(replyText).slots.length)).toBeLessThan(250)
  })
})
