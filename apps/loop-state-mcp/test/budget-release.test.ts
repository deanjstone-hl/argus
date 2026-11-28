import { describe, expect, it } from 'vitest'

import { projectedWeekEnd, releasedByProjection } from '../src/store.js'
import { ladderWorld } from './ladder-world.js'

/**
 * Release by projection (argus#101). Cumulative pace still engages the budget rung; a rung at no_opus or
 * no_new_slots also releases when the week is projected (used + burn per day × days left) to end at least
 * 5 points under the 100 - reserve line, and holds that release until the projection climbs within 2 points.
 * gate_only stays pace-only. ladderWorld has 3.5 days left and a reserve of 5, so the line is 95; its baseline
 * reading a day back sets the burn.
 */
describe('release by projection: the arithmetic', () => {
  it('projects the week end as the used share plus the burn over the days left', () => {
    expect(projectedWeekEnd(56, 7.9, 4.05)).toBeCloseTo(87.995, 3)
    expect(projectedWeekEnd(56, null, 4.05)).toBeNull()
    expect(projectedWeekEnd(56, 7.9, 0)).toBeNull()
  })

  it('the 29 Nov 2026 week: 56% used, 7.9%/day, 4.05 days left, reserve 5 releases; 11%/day holds', () => {
    expect(releasedByProjection(projectedWeekEnd(56, 7.9, 4.05), 5, false)).toBe(true)
    expect(releasedByProjection(projectedWeekEnd(56, 11, 4.05), 5, false)).toBe(false)
  })

  it('needs the projection 5 under the line to release, and stays released until it is within 2 of it', () => {
    expect(releasedByProjection(90, 5, false)).toBe(true)
    expect(releasedByProjection(90.1, 5, false)).toBe(false)
    expect(releasedByProjection(93, 5, true)).toBe(true)
    expect(releasedByProjection(93.1, 5, true)).toBe(false)
  })

  it('never releases with no projection', () => {
    expect(releasedByProjection(null, 5, false)).toBe(false)
    expect(releasedByProjection(null, 5, true)).toBe(false)
  })
})

describe('release by projection: the rung', () => {
  // Pace 1.3 is used 65 at half the week, so a baseline of 65 - b gives a burn of b a day: it ends at 65 + 3.5 b.
  it.each([
    ['pace 1.3 with a burn of 5 (ends at 82.5) releases no_new_slots', 1.3, 5, 'normal', true],
    ['pace 1.3 with a burn of 7.9 (ends at 92.65) holds no_new_slots', 1.3, 7.9, 'no_new_slots', false],
    ['pace 1.3 with a burn of 11 (ends at 103.5) holds no_new_slots', 1.3, 11, 'no_new_slots', false],
    ['pace 1.15 with a burn of 5 (ends at 75.25) releases no_opus', 1.15, 5, 'normal', true],
    ['pace 1.15 with a burn of 10 (ends at 92.5) holds no_opus', 1.15, 10, 'no_opus', false],
  ])('%s', async (_name, pace, burn, rung, released) => {
    const { afk, tick } = await ladderWorld({}, pace * 50 - burn)
    await afk.ok('status_tick', tick(pace, { slot_cap: 2 }))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: rung, budget_rung_released: released, level: rung })
  })

  it('a released no_new_slots lets a slot start, and a held one refuses it', async () => {
    const open = await ladderWorld({}, 60)
    await open.afk.ok('status_tick', open.tick(1.3, { slot_cap: 2 }))
    expect((await open.afk.call('slot_start', { issue: 'deanjstone/argus#1', thread_id: 'w1' })).isError).toBeFalsy()

    const shut = await ladderWorld({}, 57.1)
    await shut.afk.ok('status_tick', shut.tick(1.3, { slot_cap: 2 }))
    expect((await shut.afk.call('slot_start', { issue: 'deanjstone/argus#1', thread_id: 'w1' })).isError).toBe(true)
  })

  it('never releases gate_only: pace over 1.5 holds whatever the burn', async () => {
    const { afk, tick } = await ladderWorld({}, 79)
    await afk.ok('status_tick', tick(1.6))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'gate_only', budget_rung_released: false })
  })

  it('a spent allowance still gates, projection or not', async () => {
    const { afk, tick } = await ladderWorld({}, 94)
    await afk.ok('status_tick', tick(1.9))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'gate_only', budget_rung_released: false })
  })

  it('reports the projected week end beside the rung', async () => {
    const { afk, tick } = await ladderWorld({}, 60)
    await afk.ok('status_tick', tick(1.3))
    expect((await afk.ok('status_read')).pressure.projected_week_end_percent).toBeCloseTo(82.5, 1)
  })
})

describe('release by projection: hysteresis', () => {
  // The baseline is fixed at 60, so a higher used share raises the burn and the projection together.
  it('once released, stays released while the projection is inside the 3-point band, and re-engages past it', async () => {
    const { afk, tick } = await ladderWorld({}, 60)
    // used 65 (pace 1.3), burn 5: ends at 82.5, released.
    await afk.ok('status_tick', tick(1.3))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'normal', budget_rung_released: true })
    // used 68.5 (pace 1.37), burn 8.5: ends at 98.25, over the line: re-engages.
    await afk.ok('status_tick', tick(1.37))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'no_new_slots', budget_rung_released: false })
  })

  it('holds the release for a projection between 5 and 2 under the line, which a fresh engage would not release', async () => {
    // baseline 60, used 65: ends at 82.5. A tick at used 67.3 (burn 7.3, ends at 92.85) sits 2.15 under 95: held.
    const held = await ladderWorld({}, 60)
    await held.afk.ok('status_tick', held.tick(1.3))
    await held.afk.ok('status_tick', held.tick(1.346))
    expect((await held.afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'normal', budget_rung_released: true })
    // The same figures from a world that never released: a fresh engage needs 5 under, so the rung engages.
    const fresh = await ladderWorld({}, 60)
    await fresh.afk.ok('status_tick', fresh.tick(1.346))
    expect((await fresh.afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'no_new_slots', budget_rung_released: false })
  })

  it('a quiet tick_gate carries the released rung forward', async () => {
    const { afk, tick } = await ladderWorld({}, 60)
    await afk.ok('status_tick', tick(1.3))
    expect((await afk.ok('tick_gate', tick(1.3)))).toMatchObject({ changed: false })
  })
})
