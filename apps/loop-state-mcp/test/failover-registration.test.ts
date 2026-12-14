import { describe, expect, it } from 'vitest'

import { AQUILA_THREAD, MINUTE, TOKENS, text, world } from './helpers.js'

// argus#228 item 2: the failover script registers the homelab owner chat. The script is not a
// registered chat and holds no lease, and the owner may be absent (that is the takeover), so
// owner_thread_set with failover: true is allowed for homelab only once the direction holder
// has been silent 20 minutes (owner decision 2), with no fresh wake outstanding for it.

const SCRIPT = 'thread-failover-script'
const CHAT = 'thread-owner-chat-homelab'
const modelTick = (thread_id: string) => ({ thread_id, directives_version: 'v1', needs_owner: [] as string[], window_used_percent: 20 })
const register = (extra: Record<string, unknown> = {}) => ({ host: 'homelab', thread_id: CHAT, caller_thread_id: SCRIPT, failover: true, ...extra })

describe('owner_thread_set by the failover script (argus#228)', () => {
  it('registers the homelab chat once the direction holder has been silent 20 minutes, with no owner turn', async () => {
    const { as, clock } = world()
    const aquila = await as('direction', AQUILA_THREAD)
    await aquila.ok('status_tick', modelTick(AQUILA_THREAD))
    const script = await as('direction', SCRIPT)

    clock.advance(21 * MINUTE)
    const result = await script.ok('owner_thread_set', register())

    expect(result.owner_threads).toEqual({ wsl2: null, homelab: CHAT })
    // And the chat it registered can take over presence at once.
    const chat = await as('direction', CHAT)
    await chat.ok('owner_turn', { caller_thread_id: CHAT })
    expect((await chat.ok('ledger_read')).owner.present).toBe(true)
  })

  it('works when nobody holds the direction lease', async () => {
    const { as } = world({ leases: {} })
    const script = await as('direction', SCRIPT)
    const result = await script.ok('owner_thread_set', register())
    expect(result.owner_threads.homelab).toBe(CHAT)
  })

  it('refuses while the holder was seen recently, naming it and when it was last seen', async () => {
    const { as, clock } = world()
    const aquila = await as('direction', AQUILA_THREAD)
    await aquila.ok('status_tick', modelTick(AQUILA_THREAD))
    const script = await as('direction', SCRIPT)

    clock.advance(5 * MINUTE)
    const result = await script.call('owner_thread_set', register())

    expect(result.isError).toBe(true)
    expect(text(result)).toContain(AQUILA_THREAD)
    expect(text(result)).toMatch(/silent|last seen/)
    expect((await aquila.ok('lease_read')).owner_threads).toBeUndefined()
  })

  it('refuses a fresh wake to the holder: its tick run may have started (argus#114)', async () => {
    const { as, clock, post } = world()
    const aquila = await as('direction', AQUILA_THREAD)
    await aquila.ok('status_tick', modelTick(AQUILA_THREAD))
    const script = await as('direction', SCRIPT)

    clock.advance(70 * MINUTE)
    // The holder's own poller wakes it (a directives change): the thread is starting, not gone.
    await post(
      '/wake/check',
      { role: 'direction', host: 'wsl2', thread_id: AQUILA_THREAD, directives_version: 'v2', needs_owner: [], window_used_percent: 20 },
      TOKENS.direction,
    )
    clock.advance(3 * MINUTE)

    const refused = await script.call('owner_thread_set', register())
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/tick run started/)

    // Past the ack window the wake has gone unanswered, so registration proceeds.
    clock.advance(11 * MINUTE)
    expect((await script.ok('owner_thread_set', register())).owner_threads.homelab).toBe(CHAT)
  })

  it('is for the homelab chat only: the wsl2 chat still needs the holder and the owner present', async () => {
    const { as, clock } = world()
    const aquila = await as('direction', AQUILA_THREAD)
    await aquila.ok('status_tick', modelTick(AQUILA_THREAD))
    const script = await as('direction', SCRIPT)
    clock.advance(30 * MINUTE)

    const result = await script.call('owner_thread_set', register({ host: 'wsl2' }))
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/homelab/)
    expect((await aquila.ok('lease_read')).owner_threads).toBeUndefined()
  })

  it('without the failover flag nothing changes: a silent holder still refuses a stray caller', async () => {
    const { as, clock } = world()
    const aquila = await as('direction', AQUILA_THREAD)
    await aquila.ok('status_tick', modelTick(AQUILA_THREAD))
    const script = await as('direction', SCRIPT)
    clock.advance(60 * MINUTE)

    const result = await script.call('owner_thread_set', { host: 'homelab', thread_id: CHAT, caller_thread_id: SCRIPT })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(AQUILA_THREAD)
    expect((await aquila.ok('lease_read')).owner_threads).toBeUndefined()
  })

  it('the holder path is unchanged: presence still registers without the flag, silence or not', async () => {
    const { as } = world()
    const aquila = await as('direction', AQUILA_THREAD)
    await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
    const script = await as('direction', SCRIPT)
    expect((await script.call('owner_thread_set', register())).isError).toBe(true)
    await aquila.ok('owner_thread_set', { host: 'homelab', thread_id: CHAT, caller_thread_id: AQUILA_THREAD })
    expect((await aquila.ok('lease_read')).owner_threads.homelab).toBe(CHAT)
  })
})
