import { describe, expect, it } from 'vitest'

import { MINUTE, world } from './helpers.js'
import { DAY, base } from './ladder-world.js'

/**
 * argus#248 (owner, 17 Dec 2026 21:06 AEDT): the antigravity and claude-api providers are gated on the same
 * headroom ladder as Claude (argus#247): used% since the reset minus elapsed% of the provider's own window,
 * in points. A provider's window length comes with its reading (`window_days`, default 7). Over +5 no Opus,
 * over +10 no new starts on that provider, over +15 nothing; each releases 3 points below its line. A
 * provider over its line stops only its own starts.
 */

/** A reading `elapsedShare` of the way through a `windowDays` window, at `used` percent used. */
function readingAt(nowMs: number, windowDays: number, elapsedShare: number, used: number) {
  return {
    used_percent: used,
    resets_at: new Date(nowMs + (1 - elapsedShare) * windowDays * DAY).toISOString(),
    window_days: windowDays,
  }
}

describe('provider headroom ladder (argus#248)', () => {
  it('reads headroom over the provider window: a 31-day grant at 55% used, 47% elapsed is +8, no_opus', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', { ...base, provider_readings: { 'claude-api': readingAt(clock.now(), 31, 0.47, 55) } })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers['claude-api']).toMatchObject({
      provider: 'claude-api',
      used_percent: 55,
      window_days: 31,
      rung: 'no_opus',
      in_routing: true,
      out_reason: null,
    })
    expect(pressure.providers['claude-api'].headroom).toBeCloseTo(8, 5)
  })

  it('refuses an Opus start on a provider over +5 and still starts Sonnet there', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', { ...base, provider_readings: { antigravity: readingAt(clock.now(), 7, 0.4, 47) } })

    const opus = await afk.call('slot_start', {
      issue: 'deanjstone-hl/argus#1',
      thread_id: 'w1',
      provider: 'antigravity',
      model: 'claude-opus-5-5',
    })
    expect(opus.isError).toBe(true)

    const sonnet = await afk.ok('slot_start', {
      issue: 'deanjstone-hl/argus#2',
      thread_id: 'w2',
      provider: 'antigravity',
      model: 'claude-sonnet-5-5',
    })
    expect(sonnet.slot.provider).toBe('antigravity')
  })

  it('drops one provider out over +10 and refuses its starts while the others still start', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      provider_readings: {
        antigravity: readingAt(clock.now(), 7, 0.4, 55),
        'claude-api': readingAt(clock.now(), 31, 0.5, 30),
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.antigravity).toMatchObject({ in_routing: false, out_reason: 'headroom', rung: 'no_new_slots' })
    expect(pressure.providers['claude-api']).toMatchObject({ in_routing: true, out_reason: null, rung: 'normal' })

    const refused = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#3', thread_id: 'w3', provider: 'antigravity' })
    expect(refused.isError).toBe(true)

    const other = await afk.ok('slot_start', { issue: 'deanjstone-hl/argus#4', thread_id: 'w4', provider: 'claude-api' })
    expect(other.slot.provider).toBe('claude-api')
  })

  it('takes a pool at 100% used out of routing', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', { ...base, provider_readings: { antigravity: readingAt(clock.now(), 7, 0.2, 100) } })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.antigravity).toMatchObject({ in_routing: false, out_reason: 'low_remaining' })
  })

  it('releases a provider 3 points under its line, not at it (hysteresis across ticks)', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const resets = readingAt(clock.now(), 7, 0.5, 0).resets_at
    const tick = (used: number) =>
      afk.ok('status_tick', { ...base, provider_readings: { antigravity: { used_percent: used, resets_at: resets, window_days: 7 } } })

    await tick(58)
    expect((await afk.ok('status_read')).pressure.providers.antigravity.rung).toBe('no_opus')

    clock.advance(MINUTE)
    await tick(55)
    expect((await afk.ok('status_read')).pressure.providers.antigravity.rung).toBe('no_opus')

    clock.advance(MINUTE)
    await tick(53)
    expect((await afk.ok('status_read')).pressure.providers.antigravity.rung).toBe('normal')
  })

  it('refuses a window_days outside 0 to 366', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    for (const bad of [0, -7, 400]) {
      const res = await afk.call('status_tick', {
        ...base,
        provider_readings: { antigravity: { used_percent: 40, resets_at: new Date(clock.now() + DAY).toISOString(), window_days: bad } },
      })
      expect(res.isError, `window_days ${bad}`).toBe(true)
    }
  })
})
