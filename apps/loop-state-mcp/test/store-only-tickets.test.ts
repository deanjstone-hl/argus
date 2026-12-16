import { describe, expect, it } from 'vitest'

import { AFK_THREAD, AQUILA_THREAD, MINUTE, PROMOTION_TOKEN, TOKENS, text, world } from './helpers.js'
import { ladderWorld } from './ladder-world.js'

const TICKET = 'ticket:fix-login-redirect-0c8e55'
const OTHER_TICKET = 'ticket:cut-api-calls-by-caching-4b9d1e'
const GH_ISSUE = 'deanjstone/argus#701'
const PR = 'https://github.com/deanjstone/argus/pull/901'
const VERIFIED = 'Verified: PR #901 merged; CI green'

describe('store-only ticket slots (argus#289)', () => {
  it('supports slot_start, slot_report and slot_close alongside owner/repo#number slots', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const worker = await as('worker')

    await afk.ok('slot_start', { issue: GH_ISSUE, thread_id: 'worker-gh' })
    const started = await afk.ok('slot_start', { issue: TICKET, thread_id: 'worker-ticket' })
    expect(started.slot).toMatchObject({ issue: TICKET, thread_id: 'worker-ticket', state: 'running', report: null })

    const duplicate = await afk.call('slot_start', { issue: TICKET, thread_id: 'worker-other' })
    expect(duplicate.isError).toBe(true)
    expect(text(duplicate)).toMatch(/already/)

    clock.advance(5 * MINUTE)
    const wrongThread = await worker.call('slot_report', { issue: TICKET, thread_id: 'worker-gh', outcome: 'complete' })
    expect(wrongThread.isError).toBe(true)

    await worker.ok('slot_report', { issue: TICKET, thread_id: 'worker-ticket', outcome: 'complete', note: 'merged', pr: PR })
    const listed = await afk.ok('slot_list')
    expect(listed.slots).toEqual([
      expect.objectContaining({ issue: GH_ISSUE, state: 'running', report: null }),
      expect.objectContaining({
        issue: TICKET,
        state: 'running',
        report: { outcome: 'complete', note: 'merged', pr: PR, at: clock.iso() },
      }),
    ])

    clock.advance(MINUTE)
    const closed = await afk.ok('slot_close', { issue: TICKET, verified: VERIFIED })
    expect(closed.slot).toMatchObject({
      issue: TICKET,
      thread_id: 'worker-ticket',
      state: 'closed',
      previous_state: 'running',
      verified: VERIFIED,
      closed_at: clock.iso(),
    })
    expect((await afk.ok('slot_list')).slots).toEqual([expect.objectContaining({ issue: GH_ISSUE })])
  })

  it('supports park, unpark, await_ci (merge_on_green and red resume), slot_merged and slot_free', async () => {
    const { as } = world()
    const afk = await as('afk')
    const aquila = await as('direction')
    const worker = await as('worker')

    await afk.ok('slot_start', { issue: TICKET, thread_id: 'worker-1' })
    await worker.ok('slot_report', { issue: TICKET, thread_id: 'worker-1', outcome: 'needs_owner', note: 'confirm target' })
    await afk.ok('slot_park', { issue: TICKET, note: 'needs:owner' })
    await aquila.ok('slot_unpark', { issue: TICKET, note: 'owner answered' })
    await afk.ok('slot_start', { issue: TICKET, thread_id: 'worker-1' })

    await worker.ok('slot_await_ci', { issue: TICKET, thread_id: 'worker-1', ref: PR, note: 'PR ready', merge_on_green: true })
    await aquila.ok('slot_resume_ci', { issue: TICKET, note: 'checks red: unit' })
    await worker.ok('slot_await_ci', { issue: TICKET, thread_id: 'worker-1', ref: PR, note: 'PR green', merge_on_green: true })
    await aquila.ok('slot_merged', { issue: TICKET, note: 'merged #901' })
    const closed = await afk.ok('slot_close', { issue: TICKET, verified: VERIFIED })
    expect(closed.slot).toMatchObject({ issue: TICKET, state: 'closed', previous_state: 'merged' })

    await afk.ok('slot_start', { issue: OTHER_TICKET, thread_id: 'worker-2' })
    const freed = await afk.ok('slot_free', { issue: OTHER_TICKET, reason: 'worker gone' })
    expect(freed.slot).toMatchObject({ issue: OTHER_TICKET, state: 'freed', reason: 'worker gone' })
  })

  it('counts store-only slots against total and host caps and does not match budget_exempt_repos', async () => {
    const { afk, tick } = await ladderWorld()
    await afk.ok('status_tick', tick(0, { total_cap: 1, host_caps: { wsl2: 1 }, budget_exempt_repos: ['deanjstone/argus'] }))
    await afk.ok('slot_start', { issue: TICKET, thread_id: 'w1', host: 'wsl2' })

    const second = await afk.call('slot_start', { issue: OTHER_TICKET, thread_id: 'w2', host: 'wsl2' })
    expect(second.isError).toBe(true)
    expect(text(second)).toMatch(/slot cap 1 is reached/)

    // A flagged budget_exempt store-only ticket sits outside the caps, just like a GitHub issue.
    const exempt = await afk.ok('slot_start', { issue: OTHER_TICKET, thread_id: 'w2', host: 'wsl2', budget_exempt: true })
    expect(exempt.slot).toMatchObject({ issue: OTHER_TICKET, budget_exempt: true, state: 'running' })
  })

  it('accepts store-only tickets in needs_owner, pending_approvals, wake/request, relay, away_note and rebuild', async () => {
    const w = world()
    const afk = await w.as('afk')
    const aquila = await w.as('direction')
    await afk.ok('slot_start', { issue: TICKET, thread_id: 'w1' })
    await afk.ok('status_tick', {
      thread_id: AFK_THREAD,
      directives_version: 'v1',
      needs_owner: [TICKET, GH_ISSUE],
      pending_approvals: { [TICKET]: 1 },
      window_used_percent: 10,
      slot_cap: 2,
    })
    await aquila.ok('status_tick', {
      thread_id: AQUILA_THREAD,
      directives_version: 'v1',
      needs_owner: [TICKET],
      window_used_percent: 10,
    })

    const wakeReq = await w.post('/wake/request', { issue: TICKET }, PROMOTION_TOKEN)
    expect(wakeReq).toMatchObject({ status: 200, body: { recorded: true } })

    await aquila.ok('away_note', { text: 'ticket needs owner', issue: TICKET })
    await aquila.ok('relay_append', { text: 'approve ticket', issue: TICKET, caller_thread_id: AQUILA_THREAD })

    const plan = await afk.ok('slot_rebuild', {
      issues: [{ issue: TICKET, assigned: true, needs_owner: false, claimed_by: 'w1' }],
      threads: [{ thread_id: 'w1', state: 'running', issue: TICKET }],
    })
    expect(plan).toMatchObject({ agrees: true, changes: [] })

    const wakeCheck = await w.post(
      '/wake/check',
      {
        role: 'afk',
        host: 'wsl2',
        thread_id: AFK_THREAD,
        directives_version: 'v1',
        needs_owner: [TICKET, GH_ISSUE],
        window_used_percent: 10,
        takeable: 0,
      },
      TOKENS.afk,
    )
    expect(wakeCheck.status).toBe(200)
  })

  it.each([
    ['empty id', 'ticket:'],
    ['leading hyphen', 'ticket:-bad'],
    ['uppercase', 'ticket:Fix-Login'],
    ['slash in id', 'ticket:a/b'],
    ['hash in id', 'ticket:a#1'],
    ['space in id', 'ticket:a b'],
    ['bare slug without prefix', 'not-an-issue'],
  ])('refuses malformed store-only ticket ref (%s)', async (_label, badIssue) => {
    const afk = await world().as('afk')
    const result = await afk.call('slot_start', { issue: badIssue, thread_id: 'w1' })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/owner\/repo#number/)
    expect(text(result)).toMatch(/ticket:<id>/)
  })
})
