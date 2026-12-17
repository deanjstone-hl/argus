import { describe, expect, it } from 'vitest'

import { budgetRungFor, projectedWeekEnd, weeklyHeadroom } from '../src/store.js'
import { DAY, HOUR, WEEK, ladderWorld } from './ladder-world.js'

/**
 * The headroom ladder (argus#247) replaced pace and argus#101's release by projection. Headroom
 * (used% since reset minus elapsed% of the week) drives the rung and releases it when it falls 2
 * points under a line. The projected week end and the burn remain information only.
 */
const WEEK_MS = WEEK
const resetsAt = 2_000_000_000_000
const weekStart = resetsAt - WEEK_MS

describe('headroom arithmetic', () => {
  it('computes used% minus elapsed% from hour 0', () => {
    expect(weeklyHeadroom(23, resetsAt, weekStart + 21.6 * HOUR)).toBeCloseTo(10.142857, 5)
    expect(weeklyHeadroom(16, resetsAt, weekStart + 13 * HOUR)).toBeCloseTo(8.2619, 3)
    expect(weeklyHeadroom(15, resetsAt, weekStart + 0.13 * WEEK_MS)).toBeCloseTo(2, 10)
    expect(weeklyHeadroom(3, resetsAt, weekStart + 2 * HOUR)).toBeCloseTo(1.8095, 3)
  })

  it('clamps elapsed to [0, the week]', () => {
    expect(weeklyHeadroom(8, resetsAt, weekStart - DAY)).toBe(8)
    expect(weeklyHeadroom(60, resetsAt, resetsAt + HOUR)).toBe(-40)
  })

  it('an exact +10.0 is one step: no_opus, not no_new_slots', () => {
    expect(budgetRungFor(10, 'normal')).toEqual({ rung: 'no_opus', held: false })
    expect(budgetRungFor(10.01, 'normal').rung).toBe('no_new_slots')
    expect(budgetRungFor(5, 'normal').rung).toBe('normal')
    expect(budgetRungFor(15, 'normal').rung).toBe('no_new_slots')
  })
})

describe('projected week end: information only since argus#247', () => {
  it('projects the week end as the used share plus the burn over the days left', () => {
    expect(projectedWeekEnd(56, 7.9, 4.05)).toBeCloseTo(87.995, 3)
    expect(projectedWeekEnd(56, null, 4.05)).toBeNull()
    expect(projectedWeekEnd(56, 7.9, 0)).toBeNull()
  })

  it('a low projection no longer releases a rung: headroom does', async () => {
    const { afk, tick } = await ladderWorld({}, 60)
    await afk.ok('status_tick', tick(12))
    expect((await afk.ok('status_read')).pressure).toMatchObject({
      budget_rung: 'no_new_slots',
      budget_rung_released: false,
      level: 'no_new_slots',
      projected_week_end_percent: 69,
    })
  })

  it('never releases gate_only, whatever the projection', async () => {
    const { afk, tick } = await ladderWorld({}, 60)
    await afk.ok('status_tick', tick(18))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'gate_only', budget_rung_released: false })
  })

  it('a spent allowance still gates, headroom or not', async () => {
    const { afk, tick } = await ladderWorld({}, 94)
    await afk.ok('status_tick', tick(45))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'gate_only', budget_rung_released: false })
  })

  it('still reports the projected week end beside the rung', async () => {
    const { afk, tick } = await ladderWorld({}, 60)
    await afk.ok('status_tick', tick(15))
    expect((await afk.ok('status_read')).pressure.projected_week_end_percent).toBeCloseTo(82.5, 1)
  })
})

describe('release on headroom (argus#247)', () => {
  it('releases the rung as headroom drops under each line', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(12))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'no_new_slots', budget_rung_held: false })
    await afk.ok('status_tick', tick(8))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'no_opus', budget_rung_held: false })
    await afk.ok('status_tick', tick(3))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'normal', budget_rung_held: false })
  })

  it('releases as time passes with no drop in use', async () => {
    const { afk, tick, clock } = await ladderWorld()
    await afk.ok('status_tick', tick(12))
    clock.advance(2 * DAY)
    await afk.ok('status_tick', tick(12))
    const { pressure } = await afk.ok('status_read')
    expect(pressure.weekly_headroom_points).toBeCloseTo(-16.5714, 3)
    expect(pressure).toMatchObject({ budget_rung: 'normal', budget_rung_held: false })
  })

  it('holds a rung inside the 2-point band, which a fresh engage would not', async () => {
    const held = await ladderWorld()
    await held.afk.ok('status_tick', held.tick(12))
    await held.afk.ok('status_tick', held.tick(9))
    expect((await held.afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'no_new_slots', budget_rung_held: true })

    const fresh = await ladderWorld()
    await fresh.afk.ok('status_tick', fresh.tick(9))
    expect((await fresh.afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'no_opus', budget_rung_held: false })
  })

  it('a quiet tick_gate carries the held rung forward', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(12))
    expect(await afk.ok('tick_gate', tick(9))).toMatchObject({ changed: false })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ budget_rung: 'no_new_slots', budget_rung_held: true })
  })

  it('a release under +3 reaches normal at exactly +3', () => {
    expect(budgetRungFor(3.01, 'no_opus')).toEqual({ rung: 'no_opus', held: true })
    expect(budgetRungFor(3, 'no_opus')).toEqual({ rung: 'normal', held: false })
    expect(budgetRungFor(8.01, 'no_new_slots')).toEqual({ rung: 'no_new_slots', held: true })
    expect(budgetRungFor(8, 'no_new_slots')).toEqual({ rung: 'no_opus', held: false })
    expect(budgetRungFor(13.01, 'gate_only')).toEqual({ rung: 'gate_only', held: true })
    expect(budgetRungFor(13, 'gate_only')).toEqual({ rung: 'no_new_slots', held: false })
  })
})
