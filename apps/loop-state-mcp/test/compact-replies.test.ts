import { describe, expect, it } from 'vitest'

import { AFK_THREAD, MINUTE, text, world } from './helpers.js'
import { ladderWorld } from './ladder-world.js'

const SLOT_KEYS = ['host', 'issue', 'pr', 'state', 'thread_id']

describe('slot_list reply shape (issue 408)', () => {
  it('returns compact rows by default (issue 412)', async () => {
    const { as } = world()
    const afk = await as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone/argus#701', thread_id: 'worker-1' })

    const byDefault = await afk.ok('slot_list')
    const explicitCompact = await afk.ok('slot_list', { full: false })

    expect(byDefault).toEqual(explicitCompact)
    expect(Object.keys(byDefault.slots[0]).sort()).toEqual(SLOT_KEYS)
  })

  it('returns the full rows with full: true, as before (issue 412)', async () => {
    const { as } = world()
    const afk = await as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone/argus#701', thread_id: 'worker-1' })

    const { slots } = await afk.ok('slot_list', { full: true })

    expect(slots[0]).toHaveProperty('started_at')
    expect(slots[0]).toHaveProperty('holds_place')
  })

  it('keeps a realistic 40-slot compact reply under 250 characters a row (issue 412)', async () => {
    const { as } = world()
    const afk = await as('afk')
    for (let number = 1; number <= 40; number += 1) {
      await afk.ok('slot_start', { issue: `deanjstone/argus#${1000 + number}`, thread_id: `worker-${number}`, host: 'wsl2' }).catch(() => undefined)
    }

    const compact = text(await afk.call('slot_list'))
    const full = text(await afk.call('slot_list', { full: true }))

    expect(JSON.parse(compact).slots.length).toBeGreaterThan(1)
    expect(compact.length).toBeLessThan(full.length)
    expect(compact.length / JSON.parse(compact).slots.length).toBeLessThan(250)
  })

  it('returns compact rows with full: false: issue, state, host, thread and the PR when there is one', async () => {
    const { as } = world()
    const afk = await as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone/argus#701', thread_id: 'worker-1' })
    await afk.ok('slot_start', { issue: 'deanjstone/argus#702', thread_id: 'worker-2' })

    const { slots } = await afk.ok('slot_list', { full: false })

    expect(slots).toHaveLength(2)
    for (const slot of slots) expect(Object.keys(slot).sort()).toEqual(SLOT_KEYS)
    expect(slots[0]).toMatchObject({ issue: 'deanjstone/argus#701', state: 'running', thread_id: 'worker-1', pr: null })
  })

  it('shows the PR of a slot that has reported one, and the ci_ref of an awaiting_ci slot', async () => {
    const { as } = world()
    const afk = await as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone/argus#701', thread_id: 'worker-1' })
    const worker = await as('worker')
    await worker.ok('slot_await_ci', { issue: 'deanjstone/argus#701', thread_id: 'worker-1', ref: 'https://github.com/deanjstone-hl/argus/pull/900' })

    const { slots } = await afk.ok('slot_list', { full: false })

    expect(slots[0]).toMatchObject({ state: 'awaiting_ci', pr: 'https://github.com/deanjstone-hl/argus/pull/900' })
  })

  it('still filters by state in compact form', async () => {
    const { as } = world()
    const afk = await as('afk')
    await afk.ok('slot_start', { issue: 'deanjstone/argus#701', thread_id: 'worker-1' })

    const { slots } = await afk.ok('slot_list', { full: false, state: 'parked' })

    expect(slots).toEqual([])
  })
})

describe('status_tick reply size (issue 408)', () => {
  it('replies in 600 characters or less on a realistic tick, with pressure and slot cap in short form', async () => {
    const { afk, tick } = await ladderWorld()
    for (let index = 1; index <= 6; index += 1) {
      await afk.ok('slot_start', { issue: `deanjstone/argus#${700 + index}`, thread_id: `worker-${index}` })
    }

    const result = await afk.call('status_tick', tick(7.5, { total_cap: 6, budget_exempt_repos: ['deanjstone/frontend', 'deanjstone/argus'] }))
    const body = text(result)

    expect(result.isError).toBeFalsy()
    expect(body.length).toBeLessThanOrEqual(600)
    const reply = JSON.parse(body)
    expect(reply).toMatchObject({ recorded: true, holds_lease: true, lease_holder: AFK_THREAD })
    expect(reply).toHaveProperty('directives_version')
    expect(reply).toHaveProperty('pressure_level')
    expect(reply).toHaveProperty('slot_cap')
    expect(reply).not.toHaveProperty('providers')
    expect(reply).not.toHaveProperty('budget_exempt_issues')
  })

  it('never shortens a refusal: a tick from a thread that does not hold the lease returns its lease result', async () => {
    const { as, clock } = world()
    const stranger = await as('afk', 'thread-not-the-holder')
    clock.advance(MINUTE)

    const reply = await stranger.ok('status_tick', { thread_id: 'thread-not-the-holder', directives_version: 'v1', needs_owner: [] })

    expect(reply).toMatchObject({ recorded: false, holds_lease: false, lease_holder: AFK_THREAD })
  })

  it('keeps every error and note the caller sent, in full', async () => {
    const { afk, tick } = await ladderWorld()
    const errors = ['budget-signals: unreachable (ECONNREFUSED 127.0.0.1:9)', 'overrides_applied: lift_budget_rung until 2026-12-28']
    const notes = ['deanjstone/argus#701 held: waiting on needs:owner answer']

    const reply = await afk.ok('status_tick', tick(0, { total_cap: 2, errors, notes }))

    expect(reply).toMatchObject({ errors, notes })
  })
})
