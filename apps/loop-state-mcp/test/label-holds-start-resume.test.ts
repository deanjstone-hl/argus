import { describe, expect, it } from 'vitest'

import { AQUILA_THREAD, text, world } from './helpers.js'

/**
 * config#3189: a label hold `{labels, except, reason, until?}` refuses a slot start and a CI resume for an
 * issue carrying one of its labels, unless an `except` names the issue, an ancestor map or one of its labels.
 * The caller passes the issue's labels; with none passed nothing is held (the behaviour before this).
 */

const HELD = 'deanjstone/argus#801'
const EXCEPTED = 'deanjstone/argus#802'
const PR = 'https://github.com/deanjstone/argus/pull/9001'
const FUTURE = '2099-01-01T00:00:00+11:00'
const PAST = '2000-01-01T00:00:00+11:00'

const holdOf = (extra: Record<string, unknown> = {}) => ({
  labels: ['wave:held'],
  except: { issues: [EXCEPTED] },
  reason: 'owner hold',
  until: FUTURE,
  ...extra,
})

async function setup(holds: unknown[]) {
  const w = world()
  const afk = await w.as('afk')
  const worker = await w.as('worker')
  const aquila = await w.as('direction')
  await aquila.ok('owner_turn', { caller_thread_id: AQUILA_THREAD })
  await aquila.ok('directives_set', {
    record: { cadence_minutes: 30, max_slots: 4, repo_holds: [], take_next: [], ordering: [], holds },
    reason: 'test',
    expected_version: 0,
    caller_thread_id: AQUILA_THREAD,
  })
  return { ...w, afk, worker, aquila }
}

describe('slot_start under a label hold', () => {
  it('refuses a held issue and names the hold', async () => {
    const { afk } = await setup([holdOf()])
    const result = await afk.call('slot_start', { issue: HELD, thread_id: 'worker-1', labels: ['wave:held'] })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/deanjstone\/argus#801 is under a label hold \(wave:held\): owner hold/)
  })

  it('starts an excepted issue carrying the same label', async () => {
    const { afk } = await setup([holdOf()])
    const started = await afk.ok('slot_start', { issue: EXCEPTED, thread_id: 'worker-1', labels: ['wave:held'] })
    expect(started.slot).toMatchObject({ issue: EXCEPTED, state: 'running' })
  })

  it('ignores an expired hold', async () => {
    const { afk } = await setup([holdOf({ until: PAST })])
    const started = await afk.ok('slot_start', { issue: HELD, thread_id: 'worker-1', labels: ['wave:held'] })
    expect(started.slot).toMatchObject({ issue: HELD, state: 'running' })
  })

  it('starts when no labels are passed, as before', async () => {
    const { afk } = await setup([holdOf()])
    const started = await afk.ok('slot_start', { issue: HELD, thread_id: 'worker-1' })
    expect(started.slot).toMatchObject({ issue: HELD, state: 'running' })
  })
})

describe('slot_resume_ci under a label hold', () => {
  it('refuses a held awaiting_ci issue and names the hold', async () => {
    const { afk, worker, aquila } = await setup([])
    await afk.ok('slot_start', { issue: HELD, thread_id: 'worker-1' })
    await worker.ok('slot_await_ci', { issue: HELD, thread_id: 'worker-1', ref: PR })
    await aquila.ok('directives_set', {
      record: { cadence_minutes: 30, max_slots: 4, repo_holds: [], take_next: [], ordering: [], holds: [holdOf()] },
      reason: 'hold',
      expected_version: 1,
      caller_thread_id: AQUILA_THREAD,
    })
    const result = await aquila.call('slot_resume_ci', { issue: HELD, note: 'checks green', labels: ['wave:held'] })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/is under a label hold \(wave:held\): owner hold/)
  })

  it('resumes an excepted awaiting_ci issue carrying the held label', async () => {
    const { afk, worker, aquila } = await setup([])
    await afk.ok('slot_start', { issue: EXCEPTED, thread_id: 'worker-2' })
    await worker.ok('slot_await_ci', { issue: EXCEPTED, thread_id: 'worker-2', ref: PR })
    await aquila.ok('directives_set', {
      record: { cadence_minutes: 30, max_slots: 4, repo_holds: [], take_next: [], ordering: [], holds: [holdOf()] },
      reason: 'hold',
      expected_version: 1,
      caller_thread_id: AQUILA_THREAD,
    })
    const resumed = await aquila.ok('slot_resume_ci', { issue: EXCEPTED, note: 'checks green', labels: ['wave:held'] })
    expect(resumed.slot).toMatchObject({ issue: EXCEPTED, state: 'running' })
  })
})
