import { describe, expect, it } from 'vitest'

import { world } from './helpers.js'

/**
 * argus/56: a multi-repo trunk slot waits on several pushes. `ref` stays the last push (ci_ref), `refs` carries
 * the earlier ones, and slot_list shows every ref in ci_refs. A hand-over names one PR only.
 */

const A = 'deanjstone/argus#701'
const PR = 'https://github.com/deanjstone/argus/pull/9001'
const OTHER_REPO_REF = 'deanjstone/argus-config@00a9746e3043de8ca3689dd7e1e56ddeddefba3e'
const SECOND_REPO_REF = 'deanjstone/frontend@09dba31f2c9a4f0f8a3d3d1d7c5a6b7e8f901234'

type Slot = { issue: string; state: string; ci_ref: string | null; ci_refs: string[] }
type Caller = { ok: (name: string, args?: Record<string, unknown>) => Promise<any>; call: (name: string, args?: Record<string, unknown>) => Promise<any> }

const slotOf = async (caller: Caller, issue: string) => ((await caller.ok('slot_list', { full: true })).slots as Slot[]).find((slot) => slot.issue === issue)

async function started() {
  const w = world()
  const afk = await w.as('afk')
  const worker = await w.as('worker')
  const aquila = await w.as('direction')
  await afk.ok('slot_start', { issue: A, thread_id: 'worker-1' })
  return { ...w, afk, worker, aquila }
}

describe('slot_await_ci with refs', () => {
  it('stores every ref, with the last one as ci_ref', async () => {
    const { worker } = await started()

    const result = await worker.ok('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: SECOND_REPO_REF, refs: [OTHER_REPO_REF] })

    expect(result.slot).toMatchObject({ state: 'awaiting_ci', ci_ref: SECOND_REPO_REF, ci_refs: [OTHER_REPO_REF, SECOND_REPO_REF] })
    expect(await slotOf(worker, A)).toMatchObject({ ci_ref: SECOND_REPO_REF, ci_refs: [OTHER_REPO_REF, SECOND_REPO_REF] })
  })

  it('keeps the single-ref form: ci_refs is just the one ref', async () => {
    const { worker } = await started()

    await worker.ok('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: PR })

    expect(await slotOf(worker, A)).toMatchObject({ state: 'awaiting_ci', ci_ref: PR, ci_refs: [PR] })
  })

  it('refuses a malformed ref in refs and holds no slot change', async () => {
    const { worker } = await started()

    const refused = await worker.call('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: PR, refs: ['deanjstone/argus@short'] })

    expect(refused).toMatchObject({ isError: true })
    expect(await slotOf(worker, A)).toMatchObject({ state: 'running', ci_refs: [] })
  })

  it('refuses a hand-over that names more than one ref', async () => {
    const { worker } = await started()

    const refused = await worker.call('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: PR, refs: [OTHER_REPO_REF], merge_on_green: true })

    expect(refused).toMatchObject({ isError: true })
    expect(await slotOf(worker, A)).toMatchObject({ state: 'running' })
  })

  it('clears every ref when the slot resumes', async () => {
    const { worker, aquila } = await started()
    await worker.ok('slot_await_ci', { issue: A, thread_id: 'worker-1', ref: SECOND_REPO_REF, refs: [OTHER_REPO_REF] })

    await aquila.ok('slot_resume_ci', { issue: A, note: 'checks green', report_only: true })

    expect(await slotOf(aquila, A)).toMatchObject({ state: 'running', ci_ref: null, ci_refs: [] })
  })
})
