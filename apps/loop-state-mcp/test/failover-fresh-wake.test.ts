import { describe, expect, it } from 'vitest'

import { AFK_THREAD, AQUILA_THREAD, MINUTE, TOKENS, text, world } from './helpers.js'

/**
 * argus#114: on 30 Nov 2026 the homelab standby took both leases from a live WSL2 primary 3 minutes after LGN5
 * booted. Liveness read `stalled` (2 missed ticks while WSL2 was off) although the primary's poller had already
 * woken its thread. A wake sent to the holder after the stall began, still inside its ack window, means the tick
 * run has started: lease_failover refuses it, and the standby's poller answers no `failover`.
 */
const AQUILA_STANDBY = 'thread-aquila-homelab'
const AFK_STANDBY = 'thread-afk-homelab'

const modelTick = (thread_id: string) => ({ thread_id, directives_version: 'v1', needs_owner: [] as string[], window_used_percent: 20 })

const check = (role: 'afk' | 'direction', thread_id: string, extra: Record<string, unknown> = {}) => ({
  role,
  host: 'wsl2',
  thread_id,
  directives_version: 'v1',
  needs_owner: [] as string[],
  window_used_percent: 20,
  ...(role === 'afk' ? { takeable: 0 } : {}),
  ...extra,
})

async function ticked() {
  const w = world()
  const afk = await w.as('afk')
  const aquila = await w.as('direction')
  await afk.ok('status_tick', modelTick(AFK_THREAD))
  await aquila.ok('status_tick', modelTick(AQUILA_THREAD))
  const wake = (body: Record<string, unknown>) => w.post('/wake/check', body, TOKENS[body.role as 'afk' | 'direction'])
  const standbyCheck = (role: 'afk' | 'direction') => wake(check(role, role === 'afk' ? AFK_STANDBY : AQUILA_STANDBY, { host: 'homelab' }))
  const failover = () => aquila.call('lease_failover', { role: 'direction', to_thread_id: AQUILA_STANDBY, from_thread_id: AQUILA_THREAD })
  return { ...w, afk, aquila, wake, standbyCheck, failover }
}

describe('lease_failover refuses a primary whose tick run started after the stall began', () => {
  it('the 30 Nov outage: the primary boots at 70 min and its poller wakes the thread', async () => {
    const { aquila, clock, wake, standbyCheck, failover } = await ticked()

    // WSL2 is off for 70 min: 2 missed ticks, the lease reads stalled.
    clock.advance(70 * MINUTE)
    expect((await aquila.ok('status_read', { role: 'direction' })).liveness.state).toBe('stalled')

    // It boots; its poller wakes the thread (directives changed while it was off). The model tick has not run yet.
    expect((await wake(check('direction', AQUILA_THREAD, { directives_version: 'v2' }))).body).toMatchObject({ wake: true })
    clock.advance(3 * MINUTE)

    const refused = await failover()
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/tick run started/)
    expect(text(refused)).toContain(AQUILA_THREAD)
    expect(text(refused)).toMatch(/changed:directives/)
    expect(text(refused)).toContain('3 min ago')
    expect((await aquila.ok('lease_read')).leases.direction.thread_id).toBe(AQUILA_THREAD)

    // The standby's poller is not woken to fail over either.
    expect((await standbyCheck('direction')).body).toEqual({ wake: false, reason: 'primary_starting', recorded: false })
  })

  it('the hold ends once the wake goes unanswered past its ack window', async () => {
    const { aquila, clock, wake, standbyCheck, failover } = await ticked()
    clock.advance(70 * MINUTE)
    await wake(check('direction', AQUILA_THREAD, { directives_version: 'v2' }))

    clock.advance(9 * MINUTE)
    expect((await failover()).isError).toBe(true)

    // Dead thread behind a live poller: the wake stays unanswered, so failover is allowed after 10 min.
    clock.advance(2 * MINUTE)
    await wake(check('direction', AQUILA_THREAD, { directives_version: 'v2' }))
    expect((await standbyCheck('direction')).body).toMatchObject({ wake: true, reason: 'failover' })
    const moved = await aquila.ok('lease_failover', { role: 'direction', to_thread_id: AQUILA_STANDBY, from_thread_id: AQUILA_THREAD })
    expect(moved.lease).toMatchObject({ thread_id: AQUILA_STANDBY, primary_thread_id: AQUILA_THREAD })
  })

  it('answering the wake with a model tick ends the stall, so there is nothing to fail over', async () => {
    const { aquila, clock, wake, failover } = await ticked()
    clock.advance(70 * MINUTE)
    await wake(check('direction', AQUILA_THREAD, { directives_version: 'v2' }))
    clock.advance(2 * MINUTE)
    await aquila.ok('status_tick', { ...modelTick(AQUILA_THREAD), directives_version: 'v2' })

    const refused = await failover()
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/not stalled/)
  })

  it('a truly stalled primary, with no wake after the stall began, still fails over', async () => {
    const { aquila, clock, standbyCheck, failover } = await ticked()
    clock.advance(70 * MINUTE)

    expect((await standbyCheck('direction')).body).toMatchObject({ wake: true, reason: 'failover' })
    expect((await failover()).isError).toBeFalsy()
    expect((await aquila.ok('lease_read')).leases.direction.thread_id).toBe(AQUILA_STANDBY)
  })

  it('a wake left unanswered from before the stall began does not hold the failover', async () => {
    const { aquila, clock, wake, failover } = await ticked()
    // 28 min after the tick a wake goes out and nothing answers it; the primary then goes off.
    clock.advance(28 * MINUTE)
    await wake(check('direction', AQUILA_THREAD, { directives_version: 'v2' }))
    clock.advance(42 * MINUTE)

    expect((await aquila.ok('status_read', { role: 'direction' })).liveness.state).toBe('stalled')
    expect((await failover()).isError).toBeFalsy()
  })

  it('holds the afk lease the same way', async () => {
    const { afk, clock, wake } = await ticked()
    clock.advance(70 * MINUTE)
    await wake(check('afk', AFK_THREAD, { directives_version: 'v2' }))
    clock.advance(1 * MINUTE)

    const refused = await afk.call('lease_failover', { role: 'afk', to_thread_id: AFK_STANDBY, from_thread_id: AFK_THREAD })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/tick run started/)
  })
})
