import { describe, expect, it } from 'vitest'

import { AQUILA_THREAD, MINUTE, text, world } from './helpers.js'
import { ladderWorld } from './ladder-world.js'

// Half of argus-config/1772: a `budget_lift_scope` override names the issues and maps a live budget lift
// applies to. A start outside that scope is refused while the lift is what lets the rung through.

const MINIMAL = { cadence_minutes: 30, max_slots: 2, repo_holds: [], take_next: [], ordering: [] }
const UNTIL = '2030-01-01T00:00:00+11:00'
const IGNORE = { key: 'ignore_weekly_budget', value: true, until: UNTIL, reason: 'Owner: ignore the weekly ladder' }
const scope = (value: unknown, until = UNTIL) => ({ key: 'budget_lift_scope', value, until, reason: 'Owner: lift for these issues only' })

const IN_SCOPE = 'deanjstone/argus#1'
const OUT_OF_SCOPE = 'deanjstone/argus#2'
const NO_NEW_SLOTS = 1.3
const MAP = 'deanjstone/argus#10'
const CHILD_OF_MAP = 'deanjstone/argus#11'

type Direction = Awaited<ReturnType<ReturnType<typeof world>['as']>>

const setDirectives = (aquila: Direction, overrides: unknown[], expected_version = 0) =>
  aquila.call('directives_set', { record: { ...MINIMAL, overrides }, reason: 'test', expected_version, caller_thread_id: AQUILA_THREAD })

async function ownerPresent(w: ReturnType<typeof world>) {
  const aquila = await w.as('direction')
  await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
  return aquila
}

describe('the budget_lift_scope override in the validator', () => {
  it('accepts a scope with issues only, or maps only', async () => {
    const aquila = await ownerPresent(world())
    expect((await setDirectives(aquila, [scope({ maps: [], issues: [IN_SCOPE] })])).isError).toBeFalsy()
    expect((await setDirectives(aquila, [scope({ maps: [MAP], issues: [] })], 1)).isError).toBeFalsy()
  })

  it.each([
    ['both lists empty', { maps: [], issues: [] }, /must name at least one non-empty list/],
    ['an extra field', { maps: [MAP], issues: [], repo: 'o/r' }, /unknown field: repo/],
    ['a malformed entry', { maps: ['argus#10'], issues: [] }, /maps must be a list of owner\/repo#N/],
    ['a missing list', { issues: [IN_SCOPE] }, /maps must be a list of owner\/repo#N/],
    ['a non-mapping value', [IN_SCOPE], /must be a mapping/],
  ])('refuses %s', async (_label, value, problem) => {
    const aquila = await ownerPresent(world())
    const result = await setDirectives(aquila, [scope(value)])
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(problem)
  })
})

describe('slot_start while a budget lift is live', () => {
  it('refuses an out-of-scope issue and allows an in-scope one', async () => {
    const w = await ladderWorld()
    await w.afk.ok('status_tick', w.tick(1.6, { slot_cap: 2 }))
    const aquila = await ownerPresent(w)
    await setDirectives(aquila, [IGNORE, scope({ maps: [], issues: [IN_SCOPE] })]).then((r) => expect(r.isError).toBeFalsy())

    const refused = await w.afk.call('slot_start', { issue: OUT_OF_SCOPE, thread_id: 'w2' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/budget_lift_scope/)
    expect(text(refused)).toMatch(/deanjstone\/argus#2 is outside the budget lift scope/)

    expect((await w.afk.call('slot_start', { issue: IN_SCOPE, thread_id: 'w1' })).isError).toBeFalsy()
  })

  it('allows a child of a map in scope, named as the start\'s map', async () => {
    const w = await ladderWorld()
    await w.afk.ok('status_tick', w.tick(1.6, { slot_cap: 2 }))
    const aquila = await ownerPresent(w)
    await setDirectives(aquila, [IGNORE, scope({ maps: [MAP], issues: [] })]).then((r) => expect(r.isError).toBeFalsy())

    expect((await w.afk.call('slot_start', { issue: OUT_OF_SCOPE, thread_id: 'w2' })).isError).toBe(true)
    expect((await w.afk.call('slot_start', { issue: CHILD_OF_MAP, thread_id: 'w3', map: MAP })).isError).toBeFalsy()
  })

  it('applies to a lift_budget_rung that is lifting the rung', async () => {
    const w = await ladderWorld()
    await w.afk.ok('status_tick', w.tick(NO_NEW_SLOTS, { slot_cap: 2 }))
    const aquila = await ownerPresent(w)
    const lift = { key: 'lift_budget_rung', value: { slots: 1, models: ['sonnet'], weekly_ceiling_percent: 95 }, until: UNTIL, reason: 'Owner: lift' }
    await setDirectives(aquila, [lift, scope({ maps: [], issues: [IN_SCOPE] })]).then((r) => expect(r.isError).toBeFalsy())

    const refused = await w.afk.call('slot_start', { issue: OUT_OF_SCOPE, thread_id: 'w2', model: 'claude-sonnet-5-5' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/outside the budget lift scope/)
  })

  it('an expired scope entry changes nothing', async () => {
    const w = await ladderWorld()
    await w.afk.ok('status_tick', w.tick(1.6, { slot_cap: 2 }))
    const aquila = await ownerPresent(w)
    const expired = new Date(w.clock.now() - MINUTE).toISOString()
    await setDirectives(aquila, [IGNORE, scope({ maps: [], issues: [IN_SCOPE] }, expired)]).then((r) => expect(r.isError).toBeFalsy())

    expect((await w.afk.call('slot_start', { issue: OUT_OF_SCOPE, thread_id: 'w2' })).isError).toBeFalsy()
  })

  it('with no live scope the lift applies to every issue, as before', async () => {
    const w = await ladderWorld()
    await w.afk.ok('status_tick', w.tick(1.6, { slot_cap: 2 }))
    const aquila = await ownerPresent(w)
    await setDirectives(aquila, [IGNORE]).then((r) => expect(r.isError).toBeFalsy())

    expect((await w.afk.call('slot_start', { issue: OUT_OF_SCOPE, thread_id: 'w2' })).isError).toBeFalsy()
  })

  it('a scope does not restrict a start when no lift is live and the rung is normal', async () => {
    const w = await ladderWorld()
    const aquila = await ownerPresent(w)
    await setDirectives(aquila, [scope({ maps: [], issues: [IN_SCOPE] })])
    await w.afk.ok('status_tick', w.tick(1.0, { slot_cap: 2 }))

    expect((await w.afk.call('slot_start', { issue: OUT_OF_SCOPE, thread_id: 'w2' })).isError).toBeFalsy()
  })
})
