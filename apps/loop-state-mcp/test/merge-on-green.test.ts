import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import { fakeGitHub, fakeT3, observe } from './fakes.js'
import { MIGRATIONS } from '../src/store.js'
import { AFK_THREAD, AQUILA_THREAD, MIGRATION_TEST_TIMEOUT_MS, tempDbPath, text, world } from './helpers.js'

/**
 * Merge on green: a worker hands its running slot over at PR ready with `slot_await_ci` and
 * `merge_on_green: true`. That one call records the `complete` report, the PR and the flag, and
 * the slot waits as awaiting_ci. Aquila (direction) moves it on to `merged` after the merge, so
 * the tick can verify and close it, or resumes it on red so the worker fixes and reports again.
 */

const A = 'deanjstone/argus#701'
const B = 'deanjstone/argus#702'
const C = 'deanjstone/argus#703'
const D = 'deanjstone/argus#704'
const PR = 'https://github.com/deanjstone/argus/pull/9001'
const SHA = '09dba31f2c9a4f0f8a3d3d1d7c5a6b7e8f901234'

const tick = (extra: Record<string, unknown> = {}) => ({ thread_id: AFK_THREAD, directives_version: 'v1', needs_owner: [] as string[], ...extra })

type Slot = { issue: string; state: string; thread_id: string; merge_on_green: boolean; ci_ref: string | null; report: { outcome: string; pr: string | null } | null }
type Caller = { ok: (name: string, args?: Record<string, unknown>) => Promise<any>; call: (name: string, args?: Record<string, unknown>) => Promise<any> }
const slotOf = async (caller: Caller, issue: string) => ((await caller.ok('slot_list', { full: true })).slots as Slot[]).find((slot) => slot.issue === issue)

async function started(issues: string[]) {
  const w = world()
  const afk = await w.as('afk')
  const worker = await w.as('worker')
  const aquila = await w.as('direction')
  for (const [index, issue] of issues.entries()) await afk.ok('slot_start', { issue, thread_id: `worker-${index + 1}` })
  return { ...w, afk, worker, aquila }
}

const handOver = (worker: Caller, issue: string, thread = 'worker-1', extra: Record<string, unknown> = {}) =>
  worker.call('slot_await_ci', { issue, thread_id: thread, ref: PR, merge_on_green: true, ...extra })

describe('slot_await_ci with merge_on_green (hand-over)', () => {
  it('records the complete report, the PR and the field in one call', async () => {
    const { worker } = await started([A])

    const result = await worker.ok('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: PR, merge_on_green: true, note: 'PR ready' })

    expect(result.slot).toMatchObject({ state: 'awaiting_ci', merge_on_green: true, ci_ref: PR, report: { outcome: 'complete', pr: PR } })
    expect(await slotOf(worker, A)).toMatchObject({ state: 'awaiting_ci', merge_on_green: true, ci_ref: PR, report: { outcome: 'complete', pr: PR } })
  })

  it('leaves the field off for a plain await, which records no report', async () => {
    const { worker } = await started([A])

    await worker.ok('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: PR })

    expect(await slotOf(worker, A)).toMatchObject({ state: 'awaiting_ci', merge_on_green: false, report: null })
  })

  it('counts the handed-over slot toward no cap, so the next issue starts', async () => {
    const { afk, worker } = await started([A])
    await afk.ok('status_tick', tick({ total_cap: 1, host_caps: { wsl2: 1 } }))
    await handOver(worker, A)

    expect((await afk.ok('status_read')).slots).toMatchObject({ cap: 1, used: 0, free: 1, awaiting_ci: 1 })
    expect((await afk.call('slot_start', { issue: B, thread_id: 'worker-2' })).isError).toBeFalsy()
  })

  it('refuses a ref that is not a PR URL, and leaves the slot running', async () => {
    const { worker } = await started([A])

    const refused = await handOver(worker, A, 'worker-1', { ref: SHA })

    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/merge_on_green needs the PR URL/)
    expect(await slotOf(worker, A)).toMatchObject({ state: 'running', merge_on_green: false, report: null })
  })

  it('refuses a thread that does not hold the slot, and a slot that is not running', async () => {
    const { worker, afk } = await started([A])

    expect(text(await handOver(worker, A, 'worker-9'))).toMatch(/held by thread worker-1/)

    await afk.ok('slot_park', { issue: A, note: 'needs:owner' })
    expect(text(await handOver(worker, A))).toMatch(/parked, not running/)
  })

  it('past the awaiting cap, refuses and leaves the worker its running slot to wait on', async () => {
    const { worker } = await started([A, B, C, D])
    for (const [index, issue] of [A, B, C].entries()) await handOver(worker, issue, `worker-${index + 1}`)

    const refused = await handOver(worker, D, 'worker-4')

    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/3 slots already await CI \(cap 3\)/)
    expect(await slotOf(worker, D)).toMatchObject({ state: 'running', merge_on_green: false, report: null })
    // The fallback is the plain await, which shares the same cap: the worker keeps its slot and waits.
    expect((await worker.call('slot_await_ci', { issue: D, thread_id: 'worker-4', ref: PR })).isError).toBe(true)
  })

  it('is a worker tool: the afk loop and Aquila cannot hand over', async () => {
    const { afk, aquila } = await started([A])
    expect(await afk.call('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: PR, merge_on_green: true })).toMatchObject({ isError: true })
    expect(await aquila.call('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: PR, merge_on_green: true })).toMatchObject({ isError: true })
  })

  it('a handed-over slot cannot be reported on again while it waits', async () => {
    const { worker } = await started([A])
    await handOver(worker, A)
    expect((await worker.call('slot_report', { issue: A, thread_id: 'worker-1', outcome: 'complete' })).isError).toBe(true)
  })
})

describe('slot_merged (direction moves a handed-over slot on)', () => {
  it('moves a handed-over slot to merged: out of every cap, listed as merged', async () => {
    const { worker, aquila, afk } = await started([A])
    await afk.ok('status_tick', tick({ total_cap: 1 }))
    await handOver(worker, A)

    const result = await aquila.ok('slot_merged', { issue: A, note: 'merged' })

    expect(result.slot).toMatchObject({ issue: A, state: 'merged', merge_on_green: true, ci_ref: PR })
    expect((await afk.ok('status_read')).slots).toMatchObject({ used: 0, awaiting_ci: 0 })
    expect(((await afk.ok('slot_list', { state: 'merged' })).slots as Slot[]).map((slot) => slot.issue)).toEqual([A])
  })

  it('refuses slot_start on a merged slot, which waits only to be closed', async () => {
    const { worker, aquila, afk } = await started([A])
    await handOver(worker, A)
    await aquila.ok('slot_merged', { issue: A })

    const refused = await afk.call('slot_start', { issue: A, thread_id: 'worker-2' })

    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/merged/)
    expect(await slotOf(afk, A)).toMatchObject({ state: 'merged', merge_on_green: true, ci_ref: PR })
  })

  it('counts merged slots in status_read', async () => {
    const { worker, aquila, afk } = await started([A, B])
    await handOver(worker, A)
    await aquila.ok('slot_merged', { issue: A })
    expect((await afk.ok('status_read')).slots).toMatchObject({ merged: 1, awaiting_ci: 0 })
  })

  it('is a direction tool: the worker and the afk loop cannot call it', async () => {
    const { worker, afk, aquila } = await started([A])
    await handOver(worker, A)
    expect(await worker.call('slot_merged', { issue: A })).toMatchObject({ isError: true })
    expect(await afk.call('slot_merged', { issue: A })).toMatchObject({ isError: true })
    expect((await aquila.call('slot_merged', { issue: A })).isError).toBeFalsy()
  })

  it('refuses a slot that did not hand over, or is not awaiting CI', async () => {
    const { worker, aquila } = await started([A, B])
    expect(await aquila.call('slot_merged', { issue: B })).toMatchObject({ isError: true })
    await worker.ok('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: PR })
    const plain = await aquila.call('slot_merged', { issue: A })
    expect(plain.isError).toBe(true)
    expect(text(plain)).toMatch(/did not hand over merge on green/)
  })

  it('lets slot_close take a merged slot, and refuses it while it still awaits CI', async () => {
    const { worker, aquila, afk } = await started([A])
    await handOver(worker, A)

    expect((await afk.call('slot_close', { issue: A, verified: 'Verified: pr merged' })).isError).toBe(true)

    await aquila.ok('slot_merged', { issue: A })
    const closed = await afk.ok('slot_close', { issue: A, verified: 'Verified: pr merged' })
    expect(closed.slot).toMatchObject({ issue: A, state: 'closed', previous_state: 'merged' })
    expect(await slotOf(afk, A)).toBeUndefined()
  })

  it('moves a handed-over slot back on red: running, flag cleared, and the worker reports again', async () => {
    const { worker, aquila } = await started([A])
    await handOver(worker, A)

    const resumed = await aquila.ok('slot_resume_ci', { issue: A, note: 'checks red: test' })
    expect(resumed).toMatchObject({ resumed: true, slot: { state: 'running', merge_on_green: false, ci_ref: null, report: null } })

    const reported = await worker.ok('slot_report', { issue: A, thread_id: 'worker-1', outcome: 'complete', pr: PR })
    expect(reported.slot.report).toMatchObject({ outcome: 'complete', pr: PR })
  })
})

describe('slot_rebuild with a handed-over slot', () => {
  it('keeps an awaiting handed-over slot whose worker thread has finished its turn', async () => {
    const { worker, aquila } = await started([A])
    await handOver(worker, A)
    const github = fakeGitHub()
    const t3 = fakeT3()
    github.assign(A, { claimedBy: 'worker-1' })
    t3.thread('worker-1', 'settled', A)

    const report = await aquila.ok('slot_rebuild', observe(github, t3))

    expect(report.changes).toEqual([])
    expect(await slotOf(aquila, A)).toMatchObject({ state: 'awaiting_ci', merge_on_green: true })
  })

  it('keeps a merged slot whose worker thread has finished', async () => {
    const { worker, aquila } = await started([A])
    await handOver(worker, A)
    await aquila.ok('slot_merged', { issue: A })
    const github = fakeGitHub()
    const t3 = fakeT3()
    github.assign(A, { claimedBy: 'worker-1' })
    t3.thread('worker-1', 'settled', A)

    const report = await aquila.ok('slot_rebuild', observe(github, t3))

    expect(report.changes).toEqual([])
    expect(await slotOf(aquila, A)).toMatchObject({ state: 'merged' })
  })
})

describe('the merge_on_green migration', { timeout: MIGRATION_TEST_TIMEOUT_MS }, () => {
  it('keeps every slot with the flag off, and then accepts the merged state', async () => {
    const path = tempDbPath()
    const before = new DatabaseSync(path)
    const previous = MIGRATIONS.length - 1
    for (const step of MIGRATIONS.slice(0, previous)) before.exec(step as string)
    before.exec(`PRAGMA user_version = ${previous}`)
    before.prepare("INSERT INTO slots (issue, thread_id, state, started_at, updated_at, ci_ref) VALUES (?, 'worker-1', 'awaiting_ci', 1, 1, ?)").run(A, PR)
    before.close()

    const { as } = world({ path })
    const afk = await as('afk')
    expect(await slotOf(afk, A)).toMatchObject({ state: 'awaiting_ci', merge_on_green: false, ci_ref: PR })

    const upgraded = new DatabaseSync(path)
    expect(() => upgraded.prepare("UPDATE slots SET state = 'merged' WHERE issue = ?").run(A)).not.toThrow()
    upgraded.close()
  })
})
