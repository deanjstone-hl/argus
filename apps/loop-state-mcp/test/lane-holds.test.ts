import { describe, expect, it } from 'vitest'

import { AQUILA_THREAD, text, world } from './helpers.js'

// argus#242: a `lane_holds: [child]` override refuses a research child start while it is live, naming the
// entry and its `until`. An explicit owner exception that names the issue lets that one start through.

const MINIMAL = { cadence_minutes: 30, max_slots: 2, repo_holds: [], take_next: [], ordering: [] }
const UNTIL = '2030-01-01T00:00:00+11:00'
const HOLD = { key: 'lane_holds', value: ['child'], until: UNTIL, reason: 'Owner: pause research children' }
const ISSUE = 'deanjstone/argus#242'
const CHILD = 'thread-research-child-0001'

async function directionWith(overrides: unknown[]) {
  const w = world()
  const aquila = await w.as('direction')
  await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
  await aquila.ok('directives_set', {
    record: { ...MINIMAL, overrides },
    reason: 'test',
    expected_version: 0,
    caller_thread_id: AQUILA_THREAD,
  })
  return aquila
}

describe('the lane_holds override in the validator', () => {
  it('accepts a child lane hold', async () => {
    const aquila = await directionWith([HOLD])
    expect(aquila).toBeDefined()
  })

  it.each([
    ['an unknown lane', { ...HOLD, value: ['dev'] }, /lane_holds must be a non-empty list of child/],
    ['an empty list', { ...HOLD, value: [] }, /lane_holds must be a non-empty list of child/],
  ])('refuses %s', async (_label, override, problem) => {
    const w = world()
    const aquila = await w.as('direction')
    await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
    const result = await aquila.call('directives_set', {
      record: { ...MINIMAL, overrides: [override] },
      reason: 'test',
      expected_version: 0,
      caller_thread_id: AQUILA_THREAD,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(problem)
  })
})

describe('child_start while a child lane hold is live', () => {
  it('refuses a research child and names the entry and its until', async () => {
    const aquila = await directionWith([HOLD])
    const refused = await aquila.call('child_start', { thread_id: CHILD, purpose: 'research: scan the backlog', issue: ISSUE })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/lane_holds \(child\) is live until 2030-01-01T00:00:00\+11:00/)
    expect(text(refused)).toMatch(/Owner: pause research children/)
  })

  it('still lets a non-research child start', async () => {
    const aquila = await directionWith([HOLD])
    const started = await aquila.call('child_start', { thread_id: CHILD, purpose: 'bug fix worker', issue: ISSUE })
    expect(started.isError).toBeFalsy()
  })

  it('lets a research child start when the owner exception names its issue', async () => {
    const aquila = await directionWith([HOLD])
    const started = await aquila.call('child_start', {
      thread_id: CHILD,
      purpose: 'research: scan the backlog',
      issue: ISSUE,
      owner_exception: ISSUE,
    })
    expect(started.isError).toBeFalsy()
  })

  it('refuses an owner exception that names a different issue', async () => {
    const aquila = await directionWith([HOLD])
    const refused = await aquila.call('child_start', {
      thread_id: CHILD,
      purpose: 'research: scan the backlog',
      issue: ISSUE,
      owner_exception: 'deanjstone/argus#999',
    })
    expect(refused.isError).toBe(true)
  })

  it('lets a research child start once the hold has passed its until', async () => {
    const aquila = await directionWith([{ ...HOLD, until: '2020-01-01T00:00:00+11:00' }])
    const started = await aquila.call('child_start', { thread_id: CHILD, purpose: 'research: scan the backlog', issue: ISSUE })
    expect(started.isError).toBeFalsy()
  })
})
