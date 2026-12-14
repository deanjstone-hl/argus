import { describe, expect, it } from 'vitest'

import { AFK_THREAD, AQUILA_THREAD, MINUTE, text, world } from './helpers.js'

// argus#228 item 1: a relay queue held in loop-state. The homelab owner chat appends a line
// while WSL2 is away; the WSL2 tick reads it on return and drains it once acted on. Reading
// never drains, so a tick that dies between reading and acting leaves the line for the next.

const OWNER_HOMELAB = 'thread-owner-chat-homelab'
const STRAY = 'thread-stray'
const ISSUE = 'deanjstone-hl/argus#228'
const tick = (thread_id: string) => ({ thread_id, directives_version: 'v1', needs_owner: [] as string[] })

/** A world with the homelab owner chat registered, talking as itself. */
async function withHomelabChat() {
  const w = world()
  const aquila = await w.as('direction', AQUILA_THREAD)
  await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
  await aquila.ok('owner_thread_set', { host: 'homelab', thread_id: OWNER_HOMELAB, caller_thread_id: AQUILA_THREAD })
  const homelab = await w.as('direction', OWNER_HOMELAB)
  const afk = await w.as('afk', AFK_THREAD)
  return { ...w, aquila, homelab, afk }
}

describe('the relay queue (argus#228)', () => {
  it('the homelab owner chat appends, the WSL2 tick reads and drains', async () => {
    const { homelab, afk } = await withHomelabChat()

    const appended = await homelab.ok('relay_append', {
      text: 'Owner said: file it as gate_only, quote in the issue.',
      issue: ISSUE,
      caller_thread_id: OWNER_HOMELAB,
    })
    expect(appended.entry).toMatchObject({ from_thread_id: OWNER_HOMELAB, text: expect.stringContaining('gate_only'), issue: ISSUE })

    const read = await afk.ok('relay_read')
    expect(read.relay).toEqual([appended.entry])

    // A read does not drain: a second read sees the same line.
    expect((await afk.ok('relay_read')).relay).toEqual([appended.entry])

    const drained = await afk.ok('relay_drain', { caller_thread_id: AFK_THREAD })
    expect(drained.drained).toEqual([appended.entry.id])
    expect((await afk.ok('relay_read')).relay).toEqual([])
  })

  it('the direction lease holder may append too', async () => {
    const { aquila, afk } = await withHomelabChat()
    const appended = await aquila.ok('relay_append', { text: 'from the tick thread', caller_thread_id: AQUILA_THREAD })
    expect((await afk.ok('relay_read')).relay).toEqual([appended.entry])
    expect(appended.entry.issue).toBeNull()
  })

  it('is offered to the afk and direction roles, and append to direction only', async () => {
    const { as } = world()
    expect(await (await as('direction')).tools()).toEqual(expect.arrayContaining(['relay_append', 'relay_read', 'relay_drain']))
    const afkTools = await (await as('afk')).tools()
    expect(afkTools).toEqual(expect.arrayContaining(['relay_read', 'relay_drain']))
    expect(afkTools).not.toContain('relay_append')
    const workerTools = await (await as('worker')).tools()
    expect(workerTools).not.toContain('relay_append')
    expect(workerTools).not.toContain('relay_read')
    expect(workerTools).not.toContain('relay_drain')
  })

  it('a stray direction thread cannot append, and names the holder', async () => {
    const { as, afk } = await withHomelabChat()
    const stray = await as('direction', STRAY)
    const result = await stray.call('relay_append', { text: 'not mine to say', caller_thread_id: STRAY })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(AQUILA_THREAD)
    expect((await afk.ok('relay_read')).relay).toEqual([])
  })

  it('an append names its caller_thread_id', async () => {
    const { as } = await withHomelabChat()
    // No thread header either: with one, the header is the caller (argus#51), which is the point of it.
    const headerless = await as('direction')
    const result = await headerless.call('relay_append', { text: 'no caller named' })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/caller_thread_id/)
  })

  it('refuses a blank line and a malformed issue', async () => {
    const { homelab, afk } = await withHomelabChat()
    expect((await homelab.call('relay_append', { text: '  ', caller_thread_id: OWNER_HOMELAB })).isError).toBe(true)
    const bad = await homelab.call('relay_append', { text: 'x', issue: 'not-an-issue', caller_thread_id: OWNER_HOMELAB })
    expect(bad.isError).toBe(true)
    expect(text(bad)).toMatch(/owner\/repo#number/)
    expect((await afk.ok('relay_read')).relay).toEqual([])
  })

  it('only the lease holder of the role drains: the owner chat and a stray cannot', async () => {
    const { homelab, afk, as } = await withHomelabChat()
    const appended = await homelab.ok('relay_append', { text: 'wait for the tick', caller_thread_id: OWNER_HOMELAB })

    const byOwnerChat = await homelab.call('relay_drain', { caller_thread_id: OWNER_HOMELAB })
    expect(byOwnerChat.isError).toBe(true)
    expect(text(byOwnerChat)).toContain(AQUILA_THREAD)

    const stray = await as('afk', STRAY)
    const byStray = await stray.call('relay_drain', { caller_thread_id: STRAY })
    expect(byStray.isError).toBe(true)
    expect(text(byStray)).toContain(AFK_THREAD)

    expect((await afk.ok('relay_read')).relay).toEqual([appended.entry])
  })

  it('the direction holder may drain as well as the afk holder', async () => {
    const { homelab, aquila } = await withHomelabChat()
    await homelab.ok('relay_append', { text: 'for Aquila', caller_thread_id: OWNER_HOMELAB })
    expect((await aquila.ok('relay_drain', { caller_thread_id: AQUILA_THREAD })).drained).toHaveLength(1)
  })

  it('draining by id drains only those entries, oldest first', async () => {
    const { homelab, afk } = await withHomelabChat()
    const first = (await homelab.ok('relay_append', { text: 'one', caller_thread_id: OWNER_HOMELAB })).entry
    const second = (await homelab.ok('relay_append', { text: 'two', caller_thread_id: OWNER_HOMELAB })).entry
    const third = (await homelab.ok('relay_append', { text: 'three', caller_thread_id: OWNER_HOMELAB })).entry

    const drained = await afk.ok('relay_drain', { ids: [second.id, first.id], caller_thread_id: AFK_THREAD })
    expect(drained.drained).toEqual([first.id, second.id])
    expect((await afk.ok('relay_read')).relay).toEqual([third])

    // A drained id again, and an unknown one, drain nothing more.
    expect((await afk.ok('relay_drain', { ids: [first.id, 9999], caller_thread_id: AFK_THREAD })).drained).toEqual([])
    expect((await afk.ok('relay_read')).relay).toEqual([third])
  })

  it('an append between ticks is a change the afk gate reports', async () => {
    const { homelab, afk } = await withHomelabChat()
    await afk.ok('status_tick', tick(AFK_THREAD))
    await homelab.ok('relay_append', { text: 'while you were away', caller_thread_id: OWNER_HOMELAB })

    const gate = await afk.ok('tick_gate', tick(AFK_THREAD))
    expect(gate.changed).toBe(true)
    expect(gate.reasons).toContain('relay_appended')
  })

  it('entries keep their order and survive a restart', async () => {
    const { homelab, afk, as, restart, clock } = await withHomelabChat()
    await homelab.ok('relay_append', { text: 'one', caller_thread_id: OWNER_HOMELAB })
    clock.advance(MINUTE)
    const second = (await homelab.ok('relay_append', { text: 'two', caller_thread_id: OWNER_HOMELAB })).entry
    expect(second.at).toBe(clock.iso())

    restart()
    const afkAfter = await as('afk', AFK_THREAD)
    expect((await afkAfter.ok('relay_read')).relay.map((entry: { text: string }) => entry.text)).toEqual(['one', 'two'])
    void afk
  })
})
