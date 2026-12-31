import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import { AFK_THREAD, MINUTE, TOKENS, tempDbPath, world } from './helpers.js'
import { DAY, HOUR, WEEK, base, ladderWorld } from './ladder-world.js'

/**
 * The weekly budget ladder (argus#247, owner 11 Dec 2026; it replaces argus#62's pace ladder).
 * headroom = weekly % used − % of the week elapsed, in points, from hour 0. Strictly over +5
 * no_opus (the cap stays), over +10 no_new_slots, over +15 (or the allowance spent: 100 - reserve
 * used) gate_only. A rung releases 2 points under its line. Burn, allowance and ratio are
 * reported as information, and so are pace and the projected week end.
 */
describe('ladder: rung edges on headroom', () => {
  it.each([
    [-25, 'normal'],
    [-10, 'normal'],
    [0, 'normal'],
    [5, 'normal'],
    [7.5, 'no_opus'],
    [10, 'no_opus'],
    [12, 'no_new_slots'],
    [15, 'no_new_slots'],
    [18, 'gate_only'],
  ])('a weekly headroom of %s is %s', async (headroom, level) => {
    const { headroomTo } = await ladderWorld()
    const pressure = await headroomTo(headroom)
    expect(pressure.level).toBe(level)
    expect(pressure.weekly_headroom_points).toBeCloseTo(headroom, 10)
    expect(pressure.weekly_pace).toBeCloseTo(1 + headroom / 50, 10)
  })

  it('gates a heavy first day from hour 0: 23% used at 21.6 h of 168 h is no_new_slots', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK - 21.6 * HOUR).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 23, weekly_resets_at: resets })
    const { pressure } = await afk.ok('status_read')
    expect(pressure.weekly_headroom_points).toBeCloseTo(10.142857, 5)
    expect(pressure).toMatchObject({ level: 'no_new_slots', budget_rung: 'no_new_slots' })
  })

  it('reads 16% used at 13 h of 168 h as headroom +8.3 and no_opus', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK - 13 * HOUR).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 16, weekly_resets_at: resets })
    const { pressure } = await afk.ok('status_read')
    expect(pressure.weekly_headroom_points).toBeCloseTo(8.2619, 3)
    expect(pressure).toMatchObject({ level: 'no_opus', budget_rung: 'no_opus' })
  })

  it('stays normal at 15% used with 13% of the week elapsed (headroom +2)', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK * (1 - 0.13)).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 15, weekly_resets_at: resets })
    const { pressure } = await afk.ok('status_read')
    expect(pressure.weekly_headroom_points).toBeCloseTo(2, 6)
    expect(pressure).toMatchObject({ level: 'normal', budget_rung: 'normal' })
  })

  it('stays normal at 3% used two hours into the week (headroom +1.81)', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK - 2 * HOUR).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 3, weekly_resets_at: resets })
    const { pressure } = await afk.ok('status_read')
    expect(pressure.weekly_headroom_points).toBeCloseTo(1.8095, 3)
    expect(pressure).toMatchObject({ level: 'normal', budget_rung: 'normal' })
  })

  it('applies from hour 0: 6% used at the reset is headroom +6 and no_opus', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 6, weekly_resets_at: resets })
    const { pressure } = await afk.ok('status_read')
    expect(pressure).toMatchObject({ level: 'no_opus', budget_rung: 'no_opus' })
  })

  it('reads headroom, not the burn: a busy day under even pace stays normal', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + DAY + 0.584 * WEEK).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 23, weekly_resets_at: resets, reserve_percent: 5 })
    w.clock.advance(DAY)
    await afk.ok('status_tick', { ...base, weekly_used_percent: 45, weekly_resets_at: resets, reserve_percent: 5 })
    const { pressure } = await afk.ok('status_read')
    expect(pressure.budget_ratio).toBeGreaterThan(1.5)
    expect(pressure.weekly_pace).toBeCloseTo(1.08, 2)
    expect(pressure.weekly_headroom_points).toBeCloseTo(3.4, 1)
    expect(pressure).toMatchObject({ level: 'normal', budget_rung: 'normal' })
  })

  it('gate_only starts at 100 - reserve used, not at a fixed 90% (argus#1080)', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + 2 * HOUR).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 92, weekly_resets_at: resets, reserve_percent: 5 })
    expect((await afk.ok('status_read')).pressure.level).toBe('normal')
    await afk.ok('status_tick', { ...base, weekly_used_percent: 95, weekly_resets_at: resets, reserve_percent: 5 })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'gate_only', budget_ratio: null })
  })

  it('the default reserve of 10 still gates at 90% used', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + 2 * HOUR).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 89, weekly_resets_at: resets })
    expect((await afk.ok('status_read')).pressure.level).not.toBe('gate_only')
    await afk.ok('status_tick', { ...base, weekly_used_percent: 90, weekly_resets_at: resets })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'gate_only' })
  })

  it('treats an allowance that is spent as gate_only', async () => {
    const { afk, resets } = await ladderWorld()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 85, weekly_resets_at: resets, reserve_percent: 15 })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'gate_only', budget_ratio: null })
  })

  it('reports the reserve it used, defaulting to 10', async () => {
    const { afk, resets } = await ladderWorld()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 40, weekly_resets_at: resets })
    const { pressure } = await afk.ok('status_read')
    expect(pressure.reserve_percent).toBe(10)
    expect(pressure.allowance_per_day).toBeCloseTo((100 - 40 - 10) / 3.5, 10)
  })

  it('refuses a reserve outside 0 to 100', async () => {
    const { afk, tick } = await ladderWorld()
    for (const reserve of [-1, 100, 101]) {
      const result = await afk.call('status_tick', tick(0, { reserve_percent: reserve }))
      expect(result.isError).toBe(true)
      expect(result.content[0]?.text).toMatch(/reserve_percent/)
    }
  })
})

describe('ladder: the burn, reported beside the rung', () => {
  it('uses the rise over the trailing 24h, normalised by the span of the readings', async () => {
    const w = await ladderWorld()
    w.clock.advance(12 * HOUR)
    const pressure = await w.headroomTo(-5)
    expect(pressure.burn_per_day).toBeCloseTo(10, 10)
  })

  it('takes the latest reading at least 24h old as the baseline, not the oldest', async () => {
    const w = await ladderWorld()
    await w.afk.ok('status_tick', w.tick(-16))
    w.clock.advance(DAY)
    const pressure = await w.headroomTo(-10)
    expect(pressure.burn_per_day).toBeCloseTo(6, 10)
  })

  it('never reports a negative burn', async () => {
    const { headroomTo } = await ladderWorld()
    expect((await headroomTo(-25)).burn_per_day).toBe(0)
  })

  it('has no burn while under 24h of readings', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + 3.5 * DAY).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 30, weekly_resets_at: resets, reserve_percent: 100 - 30 - 35 })
    w.clock.advance(6 * HOUR)
    await afk.ok('status_tick', { ...base, weekly_used_percent: 35, weekly_resets_at: resets, reserve_percent: 30 })
    const { pressure } = await afk.ok('status_read')
    expect(pressure).toMatchObject({ burn_per_day: null, budget_ratio: null, level: 'normal' })
    expect(pressure.allowance_per_day).toBeCloseTo((100 - 35 - 30) / 3.25, 10)
  })

  it('stays normal through the 5 Nov sequence: 2% to 3% used in the first hours of the week', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK - 2.6 * HOUR).toISOString()
    const readings: Array<[number, number]> = [[0, 2], [8, 2], [29, 3], [66, 3]]
    let elapsed = 0
    for (const [minutes, used] of readings) {
      w.clock.advance((minutes - elapsed) * MINUTE)
      elapsed = minutes
      await afk.ok('status_tick', { ...base, weekly_used_percent: used, weekly_resets_at: resets })
      expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'normal', burn_per_day: null, budget_ratio: null, budget_rung_held: false })
    }
  })

  it('reports burn and ratio once a reading 24h old exists, without letting them set the rung', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + 3.5 * DAY).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 30, weekly_resets_at: resets, reserve_percent: 35 })
    w.clock.advance(DAY)
    await afk.ok('status_tick', { ...base, weekly_used_percent: 41, weekly_resets_at: resets, reserve_percent: 34 })
    const { pressure } = await afk.ok('status_read')
    expect(pressure.burn_per_day).toBeCloseTo(11, 10)
    expect(pressure.budget_ratio).toBeCloseTo(1.1, 10)
    expect(pressure.level).toBe('normal')
  })

  it('drives the rung from headroom in the first day: 10% used at 12 h is normal, 20% at 24 h is no_opus', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK - 12 * HOUR).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 10, weekly_resets_at: resets })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'normal', budget_rung: 'normal' })
    w.clock.advance(12 * HOUR)
    await afk.ok('status_tick', { ...base, weekly_used_percent: 20, weekly_resets_at: resets })
    expect((await afk.ok('status_read')).pressure.level).toBe('no_opus')
  })

  it('has no ratio in the first hour of the week, but a spent allowance still gates', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK - 30 * MINUTE).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 5, weekly_resets_at: resets })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'normal', budget_ratio: null, burn_per_day: null })
    await afk.ok('status_tick', { ...base, weekly_used_percent: 90, weekly_resets_at: resets })
    expect((await afk.ok('status_read')).pressure.level).toBe('gate_only')
  })

  it('ignores readings from the week before', async () => {
    const w = await ladderWorld()
    // The week rolled over: a fresh week at 2% used must not be measured against last week's 30%.
    w.clock.advance(4.5 * DAY)
    const next = new Date(w.clock.now() + WEEK - 2 * DAY).toISOString()
    await w.afk.ok('status_tick', { ...base, weekly_used_percent: 2, weekly_resets_at: next })
    const { pressure } = await w.afk.ok('status_read')
    expect(pressure.burn_per_day).toBeNull()
  })

  it('still gates at 100 - reserve used with no reading 24h old', async () => {
    const w = world()
    const afk = await w.as('afk')
    const resets = new Date(w.clock.now() + WEEK - 3 * HOUR).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 85, weekly_resets_at: resets, reserve_percent: 15 })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'gate_only', burn_per_day: null, budget_ratio: null })
  })
})

describe('ladder: hysteresis', () => {
  it('engages a rung only above its threshold, so headroom just under +5 from calm stays calm', async () => {
    const { headroomTo } = await ladderWorld()
    expect((await headroomTo(4)).level).toBe('normal')
    expect((await headroomTo(7)).level).toBe('no_opus')
  })

  it('does not flap around the +5 edge: +4 to +7 holds no_opus', async () => {
    const { headroomTo } = await ladderWorld()
    const levels = []
    for (const headroom of [4, 7, 4, 6, 4, 7]) levels.push((await headroomTo(headroom)).level)
    expect(levels).toEqual(['normal', 'no_opus', 'no_opus', 'no_opus', 'no_opus', 'no_opus'])
  })

  it.each([
    ['no_opus', 7.5, 4, 'no_opus', 3, 'normal'],
    ['no_new_slots', 12, 9, 'no_new_slots', 8, 'no_opus'],
    ['gate_only', 16, 14, 'gate_only', 13, 'no_new_slots'],
  ])('%s holds until headroom is 2 points under its line', async (rung, engage, within, held, below, released) => {
    const { headroomTo } = await ladderWorld()
    expect((await headroomTo(engage)).level).toBe(rung)
    const heldPressure = await headroomTo(within)
    expect(heldPressure.level).toBe(held)
    expect(heldPressure.budget_rung_held).toBe(true)
    const releasedPressure = await headroomTo(below)
    expect(releasedPressure.level).toBe(released)
  })

  it('does not mark a rung held when the headroom alone gives it', async () => {
    const { headroomTo } = await ladderWorld()
    expect((await headroomTo(7.5)).budget_rung_held).toBe(false)
  })

  it('a quiet tick_gate carries the rung forward without a flip', async () => {
    const { afk, headroomTo, tick } = await ladderWorld()
    await headroomTo(7.5)
    expect(await afk.ok('tick_gate', tick(4))).toMatchObject({ changed: false, recorded: true })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'no_opus', budget_rung_held: true })
  })

  it('a rung released between ticks does not hold into the next week', async () => {
    const w = await ladderWorld()
    await w.headroomTo(7.5)
    w.clock.advance(5 * DAY)
    const fresh = new Date(w.clock.now() + WEEK - 1.5 * DAY).toISOString()
    // Headroom +1.5 on the new week: inside the old rung's release band, but that rung belonged to the old week.
    await w.afk.ok('status_tick', { ...base, weekly_used_percent: 22.93, weekly_resets_at: fresh })
    expect((await w.afk.ok('status_read')).pressure).toMatchObject({ level: 'normal', budget_rung_held: false })
  })
})

describe('ladder: the effective level and cap', () => {
  it('is the stricter of the budget rung and the window ladder', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(7.5, { window_used_percent: 90 }))
    expect((await afk.ok('status_read')).pressure.level).toBe('no_new_slots')
    await afk.ok('status_tick', tick(18, { window_used_percent: 72 }))
    expect((await afk.ok('status_read')).pressure.level).toBe('gate_only')
    await afk.ok('status_tick', tick(-25, { window_used_percent: 72 }))
    expect((await afk.ok('status_read')).pressure.level).toBe('no_opus')
  })

  it.each([
    [3, -10, 3],
    [3, 0, 3],
    [3, 7.5, 3],
    [undefined, 7.5, null],
    [undefined, -25, null],
    [0, 7.5, 0],
    [3, 12, 0],
    [3, 18, 0],
    [undefined, 12, 0],
  ])('a total cap of %s at headroom %s is an effective cap of %s', async (cap, headroom, expected) => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(headroom, cap === undefined ? {} : { total_cap: cap }))
    expect((await afk.ok('status_read')).pressure.effective_slot_cap).toBe(expected)
  })

  it('still reads the legacy weekly fields', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(-15))
    expect((await afk.ok('status_read')).pressure).toMatchObject({
      weekly_used_percent: 35,
      weekly_pace: expect.any(Number),
      weekly_headroom_points: -15,
    })
  })

  it('takes slot_cap as the total cap from a caller that has not moved to total_cap', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(-25, { slot_cap: 2 }))
    expect((await afk.ok('status_read')).slots.cap).toBe(2)
    await afk.ok('status_tick', tick(-25, { slot_cap: 2, total_cap: 3 }))
    expect((await afk.ok('status_read')).slots.cap).toBe(3)
  })
})

describe('ladder: slot starts', () => {
  const issue = (n: number) => `deanjstone/argus#${n}`
  const caps = { host_caps: { homelab: 1, wsl2: 2 }, total_cap: 3 }

  it('refuses a start past the host cap, with room left in the total', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(0, caps))
    await afk.ok('slot_start', { issue: issue(1), thread_id: 'w1', host: 'homelab' })
    const refused = await afk.call('slot_start', { issue: issue(2), thread_id: 'w2', host: 'homelab' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/homelab slot cap 1/)
    expect((await afk.call('slot_start', { issue: issue(2), thread_id: 'w2', host: 'wsl2' })).isError).toBeFalsy()
  })

  it('refuses a start past the total cap even when the host has room', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(0, caps))
    await afk.ok('slot_start', { issue: issue(1), thread_id: 'w1', host: 'homelab' })
    await afk.ok('slot_start', { issue: issue(2), thread_id: 'w2', host: 'wsl2' })
    await afk.ok('slot_start', { issue: issue(3), thread_id: 'w3', host: 'wsl2' })
    const refused = await afk.call('slot_start', { issue: issue(4), thread_id: 'w4', host: 'wsl2' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/slot cap/)
  })

  it('keeps the directives cap at no_opus: the rung limits the model, not the slot count', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(7.5, caps))
    await afk.ok('slot_start', { issue: issue(1), thread_id: 'w1', host: 'wsl2' })
    await afk.ok('slot_start', { issue: issue(2), thread_id: 'w2', host: 'homelab' })
    await afk.ok('slot_start', { issue: issue(3), thread_id: 'w3', host: 'wsl2' })
    expect((await afk.call('slot_start', { issue: issue(4), thread_id: 'w4', host: 'wsl2' })).isError).toBe(true)
  })

  it('refuses every start from no_new_slots up', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(12, caps))
    const refused = await afk.call('slot_start', { issue: issue(1), thread_id: 'w1', host: 'wsl2' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/pressure is no_new_slots/)
  })

  it('a host with no cap is limited only by the total', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(0, { host_caps: { homelab: 1 }, total_cap: 3 }))
    for (const n of [1, 2, 3]) await afk.ok('slot_start', { issue: issue(n), thread_id: `w${n}`, host: 'wsl2' })
    expect((await afk.call('slot_start', { issue: issue(4), thread_id: 'w4', host: 'wsl2' })).isError).toBe(true)
  })

  it('a caller that sends no host caps is held to the total alone, as before', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(0, { slot_cap: 2 }))
    await afk.ok('slot_start', { issue: issue(1), thread_id: 'w1', host: 'homelab' })
    await afk.ok('slot_start', { issue: issue(2), thread_id: 'w2', host: 'homelab' })
    expect((await afk.call('slot_start', { issue: issue(3), thread_id: 'w3', host: 'wsl2' })).isError).toBe(true)
  })

  it('reports per-host used and cap in status_read, and carries the caps through a quiet tick', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(0, caps))
    await afk.ok('slot_start', { issue: issue(1), thread_id: 'w1', host: 'homelab' })
    await afk.ok('status_tick', tick(0, caps))
    expect((await afk.ok('status_read')).slots).toMatchObject({
      cap: 3,
      hosts: { homelab: { used: 1, cap: 1 }, wsl2: { used: 0, cap: 2 } },
    })
    expect(await afk.ok('tick_gate', tick(0))).toMatchObject({ changed: false, recorded: true })
    expect((await afk.ok('status_read')).slots.hosts).toMatchObject({ homelab: { cap: 1 }, wsl2: { cap: 2 } })
  })

  it('reports a null host cap when the caller sent none', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(0))
    expect((await afk.ok('status_read')).slots.hosts).toEqual({ homelab: { used: 0, cap: null }, wsl2: { used: 0, cap: null }, laptop: { used: 0, cap: null } })
  })

  it.each([
    ['a negative cap', { homelab: -1 }],
    ['a fractional cap', { wsl2: 1.5 }],
  ])('refuses %s', async (_name, host_caps) => {
    const { afk, tick } = await ladderWorld()
    const result = await afk.call('status_tick', tick(0, { host_caps }))
    expect(result.isError).toBe(true)
  })
})

describe('ladder: the quiet-tick gate and wake', () => {
  const check = (extra: Record<string, unknown> = {}) => ({
    role: 'afk',
    host: 'wsl2',
    thread_id: AFK_THREAD,
    directives_version: 'v1',
    needs_owner: [] as string[],
    window_used_percent: 20,
    takeable: 3,
    ...extra,
  })

  it('does not wake for a free slot when every host with room is full', async () => {
    const { afk, tick, post, clock } = await ladderWorld()
    await afk.ok('status_tick', tick(0, { host_caps: { homelab: 1, wsl2: 1 }, total_cap: 3 }))
    await afk.ok('slot_start', { issue: 'deanjstone/argus#1', thread_id: 'w1', host: 'homelab' })
    await afk.ok('slot_start', { issue: 'deanjstone/argus#2', thread_id: 'w2', host: 'wsl2' })
    await afk.ok('status_tick', tick(0, { host_caps: { homelab: 1, wsl2: 1 }, total_cap: 3 }))
    clock.advance(MINUTE)
    const { weekly_used_percent, weekly_resets_at } = tick(0)
    expect((await post('/wake/check', check({ weekly_used_percent, weekly_resets_at }), TOKENS.afk)).body).toEqual({
      wake: false,
      reason: 'quiet',
      recorded: true,
    })
  })

  it('wakes for a free slot while one host has room', async () => {
    const { afk, tick, post, clock } = await ladderWorld()
    await afk.ok('status_tick', tick(0, { host_caps: { homelab: 1, wsl2: 2 }, total_cap: 3 }))
    await afk.ok('slot_start', { issue: 'deanjstone/argus#1', thread_id: 'w1', host: 'homelab' })
    await afk.ok('status_tick', tick(0, { host_caps: { homelab: 1, wsl2: 2 }, total_cap: 3 }))
    clock.advance(MINUTE)
    const { weekly_used_percent, weekly_resets_at } = tick(0)
    expect((await post('/wake/check', check({ weekly_used_percent, weekly_resets_at }), TOKENS.afk)).body).toMatchObject({
      wake: true,
      reason: 'free_slot',
    })
  })

  it('a rung held by hysteresis is not a pressure change', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(7.5))
    expect(await afk.ok('tick_gate', tick(4))).toMatchObject({ changed: false })
    expect(await afk.ok('tick_gate', tick(2))).toMatchObject({ changed: true, reasons: ['pressure'] })
  })
})

describe('ladder: a rung from an older ladder gives no hysteresis (argus#63)', () => {
  /** Rewrite the stored row as an older build left it: a rung, held or not, with no ladder version. */
  const asOldLadder = (path: string, rung: string) => {
    const db = new DatabaseSync(path)
    db.prepare("UPDATE loop_status SET budget_rung = ?, budget_ladder = NULL WHERE role = 'afk'").run(rung)
    db.close()
  }

  it.each(['no_opus', 'no_new_slots', 'gate_only'])('a stored %s from the old ladder does not hold at headroom +4', async (rung) => {
    // The first tick after a ladder change reads the old rung as no hysteresis: +4 alone is normal.
    const path = tempDbPath()
    const { headroomTo } = await ladderWorld({ path })
    await headroomTo(0)
    asOldLadder(path, rung)
    const pressure = await headroomTo(4)
    expect(pressure).toMatchObject({ level: 'normal', budget_rung: 'normal', budget_rung_held: false })
  })

  it('a tick_gate after the old row resolves from headroom alone too', async () => {
    const path = tempDbPath()
    const { afk, headroomTo, tick } = await ladderWorld({ path })
    await headroomTo(0)
    asOldLadder(path, 'gate_only')
    await afk.ok('tick_gate', tick(4))
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'normal', budget_rung_held: false })
  })

  it('a row written by this ladder still holds on the next tick', async () => {
    const path = tempDbPath()
    const { headroomTo } = await ladderWorld({ path })
    await headroomTo(0)
    asOldLadder(path, 'gate_only')
    await headroomTo(4)
    expect((await headroomTo(7.5)).level).toBe('no_opus')
    expect(await headroomTo(4)).toMatchObject({ level: 'no_opus', budget_rung_held: true })
  })
})
