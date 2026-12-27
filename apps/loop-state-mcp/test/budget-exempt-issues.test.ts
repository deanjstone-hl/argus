import { describe, expect, it } from 'vitest'

import { AFK_THREAD, AQUILA_THREAD, MINUTE, TOKENS, text, world } from './helpers.js'
import { ladderWorld } from './ladder-world.js'

/**
 * argus#60: the directives key `budget_exempt_issues` names owner-chosen issues whose slot start passes
 * no_new_slots and gate_only, sits outside the caps, and runs one at a time. The server reads the list from
 * the current directives, so no client flag is needed. Headroom +12 puts the ladder at no_new_slots, +18 at gate_only.
 */
const MINIMAL = { cadence_minutes: 30, max_slots: 2, repo_holds: [], take_next: [], ordering: [] }
const issue = (n: number) => `deanjstone/argus#${n}`
const LISTED = issue(10)
const OTHER_LISTED = issue(11)
const VERIFIED = 'Verified: verify-claim merged #1 ok; CI run 123 green'

type Direction = Awaited<ReturnType<ReturnType<typeof world>['as']>>

const setDirectives = (aquila: Direction, extra: Record<string, unknown>, expected_version = 0) =>
  aquila.call('directives_set', { record: { ...MINIMAL, ...extra }, reason: 'test', expected_version, caller_thread_id: AQUILA_THREAD })

async function listed(w: Awaited<ReturnType<typeof ladderWorld>>, issues: unknown = [LISTED, OTHER_LISTED]) {
  const aquila = await w.as('direction')
  await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
  const result = await setDirectives(aquila, { budget_exempt_issues: issues })
  expect(result.isError).toBeFalsy()
  return aquila
}

describe('budget_exempt_issues in the validator', () => {
  it.each([
    ['not a list', 'deanjstone/atto#10', /budget_exempt_issues must be a list/],
    ['a repo with no number', ['deanjstone/atto'], /budget_exempt_issues\[0\]: must be owner\/repo#N/],
    ['number zero', ['deanjstone/atto#0'], /budget_exempt_issues\[0\]: must be owner\/repo#N/],
    ['a non-string', [10], /budget_exempt_issues\[0\]: must be owner\/repo#N/],
  ])('refuses %s', async (_name, value, problem) => {
    const aquila = await world().as('direction')
    await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
    const result = await setDirectives(aquila, { budget_exempt_issues: value })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(problem)
  })

  it('accepts a list of owner/repo#N, and an empty one', async () => {
    const aquila = await world().as('direction')
    await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
    expect((await setDirectives(aquila, { budget_exempt_issues: ['deanjstone/atto#10'] })).isError).toBeFalsy()
    expect((await setDirectives(aquila, { budget_exempt_issues: [] }, 1)).isError).toBeFalsy()
  })
})

describe('slot_start for a budget_exempt_issues issue', () => {
  it('starts at gate_only, with no client flag', async () => {
    const w = await ladderWorld()
    await listed(w)
    await w.afk.ok('status_tick', w.tick(18, { total_cap: 3 }))
    const started = await w.afk.ok('slot_start', { issue: LISTED, thread_id: 'w1' })
    expect(started.slot).toMatchObject({ issue: LISTED, state: 'running' })
  })

  it('also starts at no_new_slots', async () => {
    const w = await ladderWorld()
    await listed(w)
    await w.afk.ok('status_tick', w.tick(12, { total_cap: 3 }))
    expect((await w.afk.call('slot_start', { issue: LISTED, thread_id: 'w1' })).isError).toBeFalsy()
  })

  it('refuses an unlisted issue at gate_only and no_new_slots', async () => {
    const w = await ladderWorld()
    await listed(w)
    await w.afk.ok('status_tick', w.tick(18, { total_cap: 3 }))
    expect(text(await w.afk.call('slot_start', { issue: issue(1), thread_id: 'w1' }))).toMatch(/pressure is gate_only/)
    await w.afk.ok('status_tick', w.tick(12, { total_cap: 3 }))
    expect(text(await w.afk.call('slot_start', { issue: issue(1), thread_id: 'w1' }))).toMatch(/pressure is no_new_slots/)
    expect((await w.afk.ok('slot_list', { full: true })).slots).toHaveLength(0)
  })

  it('allows two listed issues by default and refuses a third until one closes', async () => {
    const w = await ladderWorld()
    await listed(w, [LISTED, OTHER_LISTED, issue(12)])
    await w.afk.ok('status_tick', w.tick(18, { total_cap: 3 }))
    await w.afk.ok('slot_start', { issue: LISTED, thread_id: 'w1' })
    expect((await w.afk.call('slot_start', { issue: OTHER_LISTED, thread_id: 'w2' })).isError).toBeFalsy()
    const refused = await w.afk.call('slot_start', { issue: issue(12), thread_id: 'w3' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/2 budget-exempt slots already run .*budget_exempt_slots is 2/)
    await w.afk.ok('slot_close', { issue: LISTED, verified: VERIFIED })
    expect((await w.afk.call('slot_start', { issue: issue(12), thread_id: 'w3' })).isError).toBeFalsy()
  })

  it('obeys a directives budget_exempt_slots of 1', async () => {
    const w = await ladderWorld()
    const aquila = await listed(w)
    await setDirectives(aquila, { budget_exempt_issues: [LISTED, OTHER_LISTED], budget_exempt_slots: 1 }, 1)
    await w.afk.ok('status_tick', w.tick(18, { total_cap: 3 }))
    await w.afk.ok('slot_start', { issue: LISTED, thread_id: 'w1' })
    const refused = await w.afk.call('slot_start', { issue: OTHER_LISTED, thread_id: 'w2' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/budget_exempt_slots is 1/)
  })

  it('sits outside the caps: starts when the cap is full, and does not fill it', async () => {
    const w = await ladderWorld()
    await listed(w)
    await w.afk.ok('status_tick', w.tick(0, { total_cap: 1, host_caps: { wsl2: 1, homelab: 1 } }))
    await w.afk.ok('slot_start', { issue: issue(1), thread_id: 'w1' })
    expect((await w.afk.call('slot_start', { issue: LISTED, thread_id: 'w2' })).isError).toBeFalsy()
    await w.afk.ok('slot_close', { issue: issue(1), verified: VERIFIED })
    expect((await w.afk.call('slot_start', { issue: issue(2), thread_id: 'w3' })).isError).toBeFalsy()
    const refused = await w.afk.call('slot_start', { issue: issue(3), thread_id: 'w4' })
    expect(text(refused)).toMatch(/effective slot cap 1 is reached \(1 running\)/)
  })

  it('is not held to a full total cap of 1', async () => {
    const w = await ladderWorld()
    await listed(w)
    await w.afk.ok('status_tick', w.tick(7.5, { total_cap: 1 }))
    await w.afk.ok('slot_start', { issue: issue(1), thread_id: 'w1' })
    expect((await w.afk.call('slot_start', { issue: LISTED, thread_id: 'w2' })).isError).toBeFalsy()
  })

  it('shares one budget-exempt limit with the efficiency:orchestrator slots, in either order (argus#87, argus#316)', async () => {
    const w = await ladderWorld()
    await listed(w)
    await w.afk.ok('status_tick', w.tick(12, { total_cap: 3 }))
    await w.afk.ok('slot_start', { issue: LISTED, thread_id: 'w1' })
    // The flagged start takes the second of the default two places beside the listed one.
    expect((await w.afk.call('slot_start', { issue: issue(2), thread_id: 'w2', budget_exempt: true })).isError).toBeFalsy()
    const flaggedRefused = await w.afk.call('slot_start', { issue: issue(3), thread_id: 'w3', budget_exempt: true })
    expect(flaggedRefused.isError).toBe(true)
    expect(text(flaggedRefused)).toMatch(/budget_exempt_slots is 2/)
    await w.afk.ok('slot_close', { issue: LISTED, verified: VERIFIED })
    expect((await w.afk.call('slot_start', { issue: issue(4), thread_id: 'w4', budget_exempt: true })).isError).toBeFalsy()
    const listedRefused = await w.afk.call('slot_start', { issue: LISTED, thread_id: 'w1' })
    expect(listedRefused.isError).toBe(true)
    expect(text(listedRefused)).toMatch(/budget_exempt_slots is 2/)
  })

  it('stops passing once a later directives version drops the issue', async () => {
    const w = await ladderWorld()
    const aquila = await listed(w)
    await setDirectives(aquila, { budget_exempt_issues: [] }, 1)
    await w.afk.ok('status_tick', w.tick(18, { total_cap: 3 }))
    expect(text(await w.afk.call('slot_start', { issue: LISTED, thread_id: 'w1' }))).toMatch(/pressure is gate_only/)
  })
})

describe('status_read and budget_exempt_issues', () => {
  it('reports the listed issues, and none before any are set', async () => {
    const w = await ladderWorld()
    await w.afk.ok('status_tick', w.tick(0, { total_cap: 3 }))
    expect((await w.afk.ok('status_read')).pressure.budget_exempt_issues).toEqual([])
    await listed(w, [OTHER_LISTED, LISTED])
    expect((await w.afk.ok('status_read')).pressure.budget_exempt_issues).toEqual([LISTED, OTHER_LISTED])
  })
})

describe('a running budget_exempt_issues slot counts as budget-exempt (argus#77)', () => {
  const wakeBody = { role: 'afk', host: 'wsl2', directives_version: 'v1', needs_owner: [] as string[], window_used_percent: 20, takeable: 3 }

  it('shows budget_exempt in slot_list and counts it in status_read, with no client flag', async () => {
    const w = await ladderWorld()
    await listed(w)
    await w.afk.ok('status_tick', w.tick(12, { total_cap: 3 }))
    await w.afk.ok('slot_start', { issue: LISTED, thread_id: 'w1' })
    const slot = (await w.afk.ok('slot_list', { full: true })).slots.find((s: { issue: string }) => s.issue === LISTED)
    expect(slot.budget_exempt).toBe(true)
    expect((await w.afk.ok('status_read')).slots.budget_exempt_running).toBe(1)
  })

  it('does not count an unlisted slot, nor one the directives later drop', async () => {
    const w = await ladderWorld()
    const aquila = await listed(w)
    await w.afk.ok('status_tick', w.tick(0, { total_cap: 3 }))
    await w.afk.ok('slot_start', { issue: issue(1), thread_id: 'w1' })
    await w.afk.ok('slot_start', { issue: LISTED, thread_id: 'w2' })
    expect((await w.afk.ok('status_read')).slots.budget_exempt_running).toBe(1)
    await setDirectives(aquila, { budget_exempt_issues: [] }, 1)
    expect((await w.afk.ok('status_read')).slots.budget_exempt_running).toBe(0)
  })

  it('wakes no free_slot for another exempt issue once the exempt limit runs', async () => {
    const w = await ladderWorld()
    await listed(w)
    await w.afk.ok('status_tick', w.tick(12, { total_cap: 3 }))
    w.clock.advance(5 * MINUTE)
    const body = { ...wakeBody, thread_id: AFK_THREAD, takeable_exempt: 1 }
    expect((await w.post('/wake/check', body, TOKENS.afk)).body).toMatchObject({ wake: true, reason: 'free_slot' })
    await w.afk.ok('slot_start', { issue: LISTED, thread_id: 'w1' })
    await w.afk.ok('status_tick', w.tick(12, { total_cap: 3 }))
    w.clock.advance(5 * MINUTE)
    expect((await w.post('/wake/check', body, TOKENS.afk)).body).toMatchObject({ wake: true, reason: 'free_slot' })
    await w.afk.ok('slot_start', { issue: OTHER_LISTED, thread_id: 'w2' })
    await w.afk.ok('status_tick', w.tick(12, { total_cap: 3 }))
    w.clock.advance(5 * MINUTE)
    expect((await w.post('/wake/check', body, TOKENS.afk)).body).toMatchObject({ wake: false })
  })
})
