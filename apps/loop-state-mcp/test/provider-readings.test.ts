import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import { MIGRATIONS } from '../src/store.js'
import { AFK_THREAD, MIGRATION_TEST_TIMEOUT_MS, MINUTE, TOKENS, tempDbPath, world } from './helpers.js'
import { DAY, HOUR, LADDER_RESERVE, WEEK, base, ladderWorld } from './ladder-world.js'

/**
 * Per-provider weekly readings, provider on slot_start, drop-out, return after reset (probe once),
 * budget rung following the worst provider still in routing, and Claude's full stop (argus#229).
 */

/** Build a provider reading whose weekly pace at `now` is `pace`, 3.5 days into the week (half elapsed). */
function readingAtPace(nowMs: number, pace: number, extra: Record<string, unknown> = {}) {
  return {
    used_percent: Number((pace * 50).toFixed(6)),
    resets_at: new Date(nowMs + 3.5 * DAY).toISOString(),
    ...extra,
  }
}

describe('per-provider readings: storage, age and validation', () => {
  it('stores readings per provider, persists omitted providers across ticks, and reports age_seconds', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const codexReset = new Date(clock.now() + 3.5 * DAY).toISOString()
    const claudeReset = new Date(clock.now() + 4 * DAY).toISOString()

    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: { used_percent: 30, resets_at: claudeReset },
        codex: { used_percent: 25, resets_at: codexReset },
      },
    })
    const recordedAt = clock.iso()

    clock.advance(15 * MINUTE)
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: { used_percent: 32, resets_at: claudeReset },
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.codex).toMatchObject({
      provider: 'codex',
      used_percent: 25,
      resets_at: codexReset,
      recorded_at: recordedAt,
      age_seconds: 15 * 60,
      out_until: null,
      in_routing: true,
      out_reason: null,
      needs_probe: false,
    })
    expect(pressure.providers.claude).toMatchObject({
      provider: 'claude',
      used_percent: 32,
      resets_at: claudeReset,
      age_seconds: 0,
      in_routing: true,
      out_reason: null,
      needs_probe: false,
    })
  })

  it('accepts provider on slot_start and shows it on the slot', async () => {
    const { as } = world()
    const afk = await as('afk')
    const started = await afk.ok('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })
    expect(started.slot.provider).toBe('codex')
    expect((await afk.ok('slot_list', { full: true })).slots[0].provider).toBe('codex')
  })

  it('refuses malformed provider readings and blank/invalid provider names', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const resets = new Date(clock.now() + 3.5 * DAY).toISOString()

    for (const bad of [
      { codex: { used_percent: 40 } },
      { codex: { resets_at: resets } },
      { codex: { used_percent: 101, resets_at: resets } },
      { codex: { used_percent: -1, resets_at: resets } },
      { codex: { used_percent: 40, resets_at: 'not-a-date' } },
      { codex: { out_until: 'not-a-date' } },
      { codex: {} },
      { 'Bad Provider': { used_percent: 40, resets_at: resets } },
    ]) {
      const res = await afk.call('status_tick', { ...base, provider_readings: bad })
      expect(res.isError, JSON.stringify(bad)).toBe(true)
    }

    const badSlot = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'Not Valid!' })
    expect(badSlot.isError).toBe(true)
  })
})

describe('provider drop-out rules (Decision 11)', () => {
  it('drops a provider out at pace above 1.25 and refuses slot_start for it while allowing others', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 0.6),
        codex: readingAtPace(clock.now(), 1.3),
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.codex).toMatchObject({ in_routing: false, out_reason: 'pace' })
    expect(pressure.providers.claude).toMatchObject({ in_routing: true, out_reason: null })

    const refused = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/codex.*out/i)

    const allowed = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'claude' })
    expect(allowed.isError).toBeFalsy()
  })

  it('drops a provider out when under 10% left, even when pace is under 1.25', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const nearReset = new Date(clock.now() + 2 * HOUR).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 0.5),
        codex: { used_percent: 91, resets_at: nearReset },
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.codex).toMatchObject({ in_routing: false, out_reason: 'low_remaining' })

    const refused = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/codex.*out|10%/i)
  })

  it('drops a provider out until its retry time (out_until) and returns it once that time passes', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const retryAt = new Date(clock.now() + 30 * MINUTE).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 0.5),
        codex: readingAtPace(clock.now(), 0.5, { out_until: retryAt }),
      },
    })

    expect((await afk.ok('status_read')).pressure.providers.codex).toMatchObject({
      in_routing: false,
      out_reason: 'retry_after',
      out_until: retryAt,
    })
    const refused = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })
    expect(refused.isError).toBe(true)

    clock.advance(30 * MINUTE)
    expect((await afk.ok('status_read')).pressure.providers.codex).toMatchObject({
      in_routing: true,
      out_reason: null,
    })
    const allowed = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })
    expect(allowed.isError).toBeFalsy()
  })
})

describe('return after reset and probe-once (Decision 13)', () => {
  it('returns a dropped-out non-Claude provider after its reset with needs_probe, allowing one probe job until a fresh reading arrives', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const codexReset = new Date(clock.now() + 2 * HOUR).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 3,
      provider_readings: {
        claude: readingAtPace(clock.now(), 0.5),
        codex: { used_percent: 92, resets_at: codexReset },
      },
    })
    expect((await afk.ok('status_read')).pressure.providers.codex).toMatchObject({
      in_routing: false,
      out_reason: 'low_remaining',
      needs_probe: false,
    })

    clock.advance(2 * HOUR)
    expect((await afk.ok('status_read')).pressure.providers.codex).toMatchObject({
      in_routing: true,
      out_reason: null,
      needs_probe: true,
      rung: 'normal',
    })

    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })).isError).toBeFalsy()
    const second = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#2', thread_id: 'w2', provider: 'codex' })
    expect(second.isError).toBe(true)
    expect(second.content[0]?.text).toMatch(/probe|fresh reading/i)

    const nextReset = new Date(clock.now() + WEEK - HOUR).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 3,
      provider_readings: {
        codex: { used_percent: 5, resets_at: nextReset },
      },
    })
    expect((await afk.ok('status_read')).pressure.providers.codex.needs_probe).toBe(false)
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#2', thread_id: 'w2', provider: 'codex' })).isError).toBeFalsy()
  })

  it('a successful probe of a provider with no quota figure clears needs_probe until its next drop-out', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 3,
      provider_readings: { opencode: { out_until: new Date(clock.now() + HOUR).toISOString() } },
    })
    clock.advance(2 * HOUR)
    expect((await afk.ok('status_read')).pressure.providers.opencode).toMatchObject({ in_routing: true, needs_probe: true })

    const probed = await afk.ok('status_tick', { ...base, slot_cap: 3, provider_readings: { opencode: { out_until: null } } })
    expect(probed.recorded).toBe(true)
    expect((await afk.ok('status_read')).pressure.providers.opencode).toMatchObject({
      in_routing: true,
      out_reason: null,
      needs_probe: false,
      recorded_at: clock.iso(),
    })
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'opencode' })).isError).toBeFalsy()
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#2', thread_id: 'w2', provider: 'opencode' })).isError).toBeFalsy()

    await afk.ok('status_tick', { ...base, slot_cap: 3, provider_readings: { opencode: { out_until: new Date(clock.now() + HOUR).toISOString() } } })
    clock.advance(2 * HOUR)
    expect((await afk.ok('status_read')).pressure.providers.opencode.needs_probe).toBe(true)
  })

  it('a start on a provider with no quota figure is its probe: it counts in routing and the next start needs no reading', async () => {
    const { as } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', { ...base, slot_cap: 3 })

    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'antigravity' })).isError).toBeFalsy()
    expect((await afk.ok('status_read')).pressure.providers.antigravity).toMatchObject({ in_routing: true, needs_probe: false })
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#2', thread_id: 'w2', provider: 'antigravity' })).isError).toBeFalsy()

    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#3', thread_id: 'w3', provider: 'claude' })).isError).toBeFalsy()
    const beyondCap = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#4', thread_id: 'w4', provider: 'claude' })
    expect(beyondCap.isError).toBe(true)
    expect(beyondCap.content[0]?.text).toMatch(/cap/i)
  })
})

describe('provider routing without a hand-added reading (argus#237)', () => {
  it('keeps Claude in routing on its window alone when every recorded provider is out', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const out = new Date(clock.now() + HOUR).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 3,
      provider_readings: { codex: { out_until: out }, antigravity: { out_until: out } },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.codex).toMatchObject({ in_routing: false, out_reason: 'retry_after' })
    expect(pressure.providers.antigravity).toMatchObject({ in_routing: false, out_reason: 'retry_after' })
    expect(pressure.providers.claude).toMatchObject({ in_routing: true, used_percent: null, out_reason: null })
    expect(pressure.level).toBe('normal')
    expect(pressure.effective_slot_cap).toBe(3)
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'opencode' })).isError).toBeFalsy()
  })

  it('records the probe a start on a provider with no quota figure carries, so more work routes to it', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 3,
      provider_readings: { codex: { out_until: new Date(clock.now() + HOUR).toISOString() } },
    })
    expect((await afk.ok('status_read')).pressure.providers.opencode).toBeUndefined()

    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'opencode' })).isError).toBeFalsy()
    expect((await afk.ok('status_read')).pressure.providers.opencode).toMatchObject({
      in_routing: true,
      out_reason: null,
      needs_probe: false,
    })
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#2', thread_id: 'w2', provider: 'opencode' })).isError).toBeFalsy()
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#3', thread_id: 'w3', provider: 'opencode' })).isError).toBeFalsy()
  })

  it('still refuses a start on a provider that is out, and records no probe for it', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 3,
      provider_readings: { opencode: { out_until: new Date(clock.now() + HOUR).toISOString() } },
    })
    const outStart = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'opencode' })
    expect(outStart.isError).toBe(true)
    expect(outStart.content[0]?.text).toMatch(/out of routing/i)
    expect((await afk.ok('status_read')).pressure.providers.opencode).toMatchObject({ in_routing: false, out_reason: 'retry_after' })
  })
})

describe('budget rung follows the worst provider still in routing (Decision 11)', () => {
  it('sets budget rung to no_opus when one in-routing provider is at no_opus and another is normal', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 0.5),
        codex: readingAtPace(clock.now(), 1.15),
        antigravity: readingAtPace(clock.now(), 1.4), // out — ignored for rung
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.budget_rung).toBe('no_opus')
    expect(pressure.level).toBe('no_opus')
    expect(pressure.effective_slot_cap).toBe(2)
  })

  it('argus#306: Claude stays in routing on pace above 1.25 while its headroom is between +5 and +10 (no_opus)', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    // 1.75 days into the week: used 32.5% is pace 1.3 and headroom 32.5 - 25 = +7.5 points.
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: { used_percent: 32.5, resets_at: new Date(clock.now() + 5.25 * DAY).toISOString() },
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.claude.pace).toBeGreaterThan(1.25)
    expect(pressure.providers.claude.headroom).toBeCloseTo(7.5, 5)
    expect(pressure.providers.claude).toMatchObject({ in_routing: true, out_reason: null, rung: 'no_opus' })
    expect(pressure.budget_rung).toBe('no_opus')
  })

  it('ignores a dropped-out provider when choosing the rung: hot Claude leaves calm Codex at normal', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 1.3), // hot (no_new_slots), NOT full stop -> drops out
        codex: readingAtPace(clock.now(), 0.5), // calm -> still in
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.claude).toMatchObject({ in_routing: false, out_reason: 'headroom' })
    expect(pressure.providers.codex).toMatchObject({ in_routing: true, rung: 'normal' })
    expect(pressure.budget_rung).toBe('normal')
    expect(pressure.level).toBe('normal')
    expect(pressure.effective_slot_cap).toBe(2)

    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'claude' })).isError).toBe(true)
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })).isError).toBeFalsy()
  })

  it('argus#477: keeps Claude rung as the floor when Claude is out on low_remaining and another provider is in routing', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    // 84.1% of the week elapsed, 93% used: headroom is +8.9 points (no_opus), and under 10% is left.
    const resets = new Date(clock.now() + 0.159 * WEEK).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      weekly_used_percent: 93,
      weekly_resets_at: resets,
      reserve_percent: LADDER_RESERVE,
      provider_readings: {
        claude: { used_percent: 93, resets_at: resets },
        codex: readingAtPace(clock.now(), 0.3),
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.claude).toMatchObject({ in_routing: false, out_reason: 'low_remaining', rung: 'no_opus' })
    expect(pressure.providers.codex).toMatchObject({ in_routing: true, rung: 'normal' })
    expect(pressure.budget_rung).toBe('no_opus')
    expect(pressure.level).toBe('no_opus')

    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })).isError).toBeFalsy()
  })

  it('sets budget rung to no_new_slots when every provider is out (and Claude is not at full stop)', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 1.3),
        codex: readingAtPace(clock.now(), 1.35),
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.budget_rung).toBe('no_new_slots')
    expect(pressure.level).toBe('no_new_slots')
    expect(pressure.effective_slot_cap).toBe(0)
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })).isError).toBe(true)
  })
})

describe('Claude full stop stops Claude, not a provider that spends no Claude quota (Decision 11, argus#270)', () => {
  it('refuses a Claude start but starts Codex when Claude weekly pace exceeds 1.5 (gate_only), Codex calm', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 1.6),
        codex: readingAtPace(clock.now(), 0.3),
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.claude).toMatchObject({ in_routing: false, out_reason: 'full_stop' })
    expect(pressure.budget_rung).toBe('gate_only')
    expect(pressure.level).toBe('gate_only')
    expect(pressure.effective_slot_cap).toBe(0)

    const refused = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'claude' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/gate_only/)
    // argus#270: Codex spends no Claude quota, so the full stop leaves it in routing.
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#2', thread_id: 'w2', provider: 'codex' })).isError).toBeFalsy()
  })

  it('refuses a Claude start but starts Codex when Claude weekly allowance is spent (90% used with default 10% reserve)', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const nearReset = new Date(clock.now() + 2 * HOUR).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: { used_percent: 90, resets_at: nearReset },
        codex: readingAtPace(clock.now(), 0.3),
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.budget_rung).toBe('gate_only')
    expect(pressure.level).toBe('gate_only')
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'claude' })).isError).toBe(true)
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#2', thread_id: 'w2', provider: 'codex' })).isError).toBeFalsy()
  })

  it('refuses a Claude start but starts Codex at window gate_only (>= 95%), as at window no_new_slots (86%)', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      window_used_percent: 86,
      provider_readings: {
        claude: readingAtPace(clock.now(), 0.5),
        codex: readingAtPace(clock.now(), 0.4),
      },
    })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'normal', budget_rung: 'normal' })
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'claude' })).isError).toBe(true)
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1', provider: 'codex' })).isError).toBeFalsy()

    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      window_used_percent: 95,
      provider_readings: {
        claude: readingAtPace(clock.now(), 0.5),
        codex: readingAtPace(clock.now(), 0.4),
      },
    })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'gate_only', budget_rung: 'gate_only' })
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#3', thread_id: 'w3', provider: 'claude' })).isError).toBe(true)
    expect((await afk.call('slot_start', { issue: 'deanjstone-hl/argus#2', thread_id: 'w2', provider: 'codex' })).isError).toBeFalsy()
  })
})

describe('POST /wake/check and schema migration with provider readings', { timeout: MIGRATION_TEST_TIMEOUT_MS }, () => {
  it('wakes for free_slot when Claude is hot (not full stop) and Codex is in routing, and stays quiet on Claude full stop', async () => {
    const { as, clock, post } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 1.3),
        codex: readingAtPace(clock.now(), 0.5),
      },
    })

    const wakeable = await post(
      '/wake/check',
      {
        role: 'afk',
        host: 'wsl2',
        thread_id: AFK_THREAD,
        directives_version: 'v1',
        needs_owner: [],
        window_used_percent: 20,
        takeable: 2,
      },
      TOKENS.afk,
    )
    expect(wakeable.status).toBe(200)
    expect(wakeable.body).toMatchObject({ wake: true, reason: 'free_slot' })

    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        claude: readingAtPace(clock.now(), 1.6),
        codex: readingAtPace(clock.now(), 0.5),
      },
    })
    const stopped = await post(
      '/wake/check',
      {
        role: 'afk',
        host: 'wsl2',
        thread_id: AFK_THREAD,
        directives_version: 'v1',
        needs_owner: [],
        window_used_percent: 20,
        takeable: 2,
      },
      TOKENS.afk,
    )
    expect(stopped.status).toBe(200)
    expect(stopped.body).toEqual({ wake: false, reason: 'quiet', recorded: true })
  })

  it('argus#477: still wakes for free_slot when Claude is out on low_remaining at no_new_slots and Codex can take a start', async () => {
    const { as, clock, post } = world()
    const afk = await as('afk')
    // 80% of the week elapsed, 93% used: headroom is +13 points (no_new_slots), and under 10% is left.
    const resets = new Date(clock.now() + 0.2 * WEEK).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      weekly_used_percent: 93,
      weekly_resets_at: resets,
      reserve_percent: LADDER_RESERVE,
      provider_readings: {
        claude: { used_percent: 93, resets_at: resets },
        codex: readingAtPace(clock.now(), 0.3),
      },
    })

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers.claude).toMatchObject({ in_routing: false, out_reason: 'low_remaining', rung: 'no_new_slots' })
    expect(pressure.budget_rung).toBe('no_new_slots')
    expect(pressure.level).toBe('no_new_slots')

    const wakeable = await post(
      '/wake/check',
      {
        role: 'afk',
        host: 'wsl2',
        thread_id: AFK_THREAD,
        directives_version: 'v1',
        needs_owner: [],
        window_used_percent: 20,
        takeable: 2,
      },
      TOKENS.afk,
    )
    expect(wakeable.status).toBe(200)
    expect(wakeable.body).toMatchObject({ wake: true, reason: 'free_slot' })
  })

  it('argus#477: a provider improvement still inside its pressure dwell does not wake free_slot', async () => {
    const { as, clock, post } = world()
    const afk = await as('afk')
    const out = new Date(clock.now() + HOUR).toISOString()
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: { claude: { out_until: out }, codex: { out_until: out } },
    })
    expect((await afk.ok('status_read')).pressure).toMatchObject({ level: 'no_new_slots', budget_rung: 'no_new_slots' })

    const check = {
      role: 'afk',
      host: 'wsl2',
      thread_id: AFK_THREAD,
      directives_version: 'v1',
      needs_owner: [],
      window_used_percent: 20,
      takeable: 2,
    }
    const codexBack = () => ({ provider_readings: { codex: readingAtPace(clock.now(), 0.3, { out_until: null }) } })
    clock.advance(10 * MINUTE)
    expect((await post('/wake/check', { ...check, ...codexBack() }, TOKENS.afk)).body).toEqual({
      wake: false,
      reason: 'quiet',
      recorded: true,
    })
    clock.advance(20 * MINUTE)
    expect((await post('/wake/check', { ...check, ...codexBack() }, TOKENS.afk)).body).toEqual({
      wake: true,
      reason: 'changed:pressure',
      recorded: false,
    })
  })

  it('upgrades a db from the previous schema version, adding provider_readings and slots.provider', async () => {
    const path = tempDbPath()
    const previous = new DatabaseSync(path)
    for (const step of MIGRATIONS.slice(0, MIGRATIONS.length - 1)) previous.exec(step as string)
    previous.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`)
    previous.prepare("INSERT INTO slots (issue, thread_id, state, host, started_at, updated_at) VALUES ('deanjstone/argus#1', 'w1', 'running', 'wsl2', 1, 1)").run()
    previous.close()

    const { as } = world({ path })
    const afk = await as('afk')
    expect((await afk.ok('slot_list', { full: true })).slots[0]).toMatchObject({ issue: 'deanjstone/argus#1', provider: null })
    expect((await afk.ok('status_read')).pressure.providers).toEqual({})
  })
})

describe('no-provider slot_start defaults to Claude (argus#252)', () => {
  it('refuses a no-provider slot_start when Claude is out on pace, and keeps Claude rung/hysteresis when another in-routing provider sets the global rung', async () => {
    const { as, clock } = world()
    const afk = await as('afk')

    // Establish a Claude weekly baseline so pace is readable (past the first day).
    const resets = new Date(clock.now() + DAY + 3.5 * DAY).toISOString()
    await afk.ok('status_tick', { ...base, weekly_used_percent: 30, weekly_resets_at: resets, reserve_percent: LADDER_RESERVE })
    await afk.ok('status_tick', base) // leaves baseline reading as only history
    clock.advance(DAY)

    // Register opencode as an in-routing provider with no reading (needs probe).
    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      provider_readings: {
        opencode: { out_until: new Date(clock.now() + 1 * MINUTE).toISOString() },
      },
    })
    clock.advance(2 * MINUTE)

    const tick = {
      ...base,
      slot_cap: 2,
      window_used_percent: 20,
      weekly_used_percent: 64,
      weekly_resets_at: resets,
      reserve_percent: LADDER_RESERVE,
    }
    await afk.ok('status_tick', tick)

    const { pressure } = await afk.ok('status_read')
    // Global rung stays normal because the in-routing provider (opencode) is normal.
    expect(pressure.budget_rung).toBe('normal')
    expect(pressure.providers.claude).toMatchObject({
      in_routing: false,
      out_reason: 'headroom',
    })
    expect(pressure.providers.claude.pace).toBeGreaterThan(1.25)
    expect(pressure.providers.claude.rung).toBe('no_new_slots')
    expect(pressure.providers.opencode).toMatchObject({
      in_routing: true,
      needs_probe: true,
      rung: 'normal',
    })

    const refused = await afk.call('slot_start', { issue: 'deanjstone-hl/argus#1', thread_id: 'w1' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toMatch(/claude/i)
    expect(refused.content[0]?.text).toMatch(/out of routing|pace/i)

    clock.advance(30 * MINUTE)
    const hysteresisTick = {
      ...base,
      slot_cap: 2,
      window_used_percent: 20,
      weekly_used_percent: 59,
      weekly_resets_at: resets,
      reserve_percent: LADDER_RESERVE,
    }
    await afk.ok('status_tick', hysteresisTick)
    const after = (await afk.ok('status_read')).pressure
    expect(after.providers.claude.rung).toBe('no_new_slots')
  })
})

/**
 * argus#270: the owner's standing entry (10 Dec 2026 19:20 AEDT, directives) leaves slots and children on
 * Codex, OpenCode, Kiro and Antigravity outside the Claude gates: they start at any Claude rung, bounded by
 * their own provider limits, the gates and the directives slot cap. The global rung follows the worst
 * provider still in routing (argus#229), so before this a held Claude no_new_slots refused a start that
 * spends no Claude quota.
 */
describe('a start that names a non-Claude provider is gated by its own rung, not Claude\'s (argus#270)', () => {
  const A = 'deanjstone-hl/argus#1'
  const B = 'deanjstone-hl/argus#2'
  const C = 'deanjstone-hl/argus#3'
  const PR = 'https://github.com/deanjstone-hl/argus/pull/270'

  /**
   * A world with Claude's rung held at no_new_slots (headroom +12 engages it, +11 holds it above the
   * +8 release) and Antigravity in routing at pace 0.4.
   */
  async function heldClaudeRung() {
    const w = await ladderWorld()
    const antigravity = { provider_readings: { antigravity: readingAtPace(w.clock.now(), 0.4) } }
    await w.afk.ok('status_tick', w.tick(12, { slot_cap: 2, ...antigravity }))
    await w.afk.ok('status_tick', w.tick(11, { slot_cap: 2, ...antigravity }))
    return { ...w, antigravity }
  }

  it('starts an antigravity slot while Claude holds no_new_slots, and still refuses a Claude start', async () => {
    const { afk } = await heldClaudeRung()

    const { pressure } = await afk.ok('status_read')
    expect(pressure.budget_rung).toBe('no_new_slots')
    expect(pressure.providers.claude).toMatchObject({ rung: 'no_new_slots', in_routing: false, out_reason: 'headroom' })
    expect(pressure.providers.antigravity).toMatchObject({ rung: 'normal', in_routing: true })
    expect(pressure.effective_slot_cap).toBe(0)

    const started = await afk.ok('slot_start', { issue: A, thread_id: 'w1', provider: 'antigravity' })
    expect(started.slot).toMatchObject({ issue: A, provider: 'antigravity', state: 'running' })

    for (const start of [
      { issue: B, thread_id: 'w2', provider: 'claude' },
      { issue: C, thread_id: 'w3' },
    ]) {
      const refused = await afk.call('slot_start', start)
      expect(refused.isError, JSON.stringify(start)).toBe(true)
      expect(refused.content[0]?.text).toMatch(/pressure is no_new_slots/)
    }
  })

  it('counts a non-Claude start against the directives slot cap, not Claude\'s zeroed effective cap', async () => {
    const { afk } = await heldClaudeRung()

    expect((await afk.call('slot_start', { issue: A, thread_id: 'w1', provider: 'antigravity' })).isError).toBeFalsy()
    expect((await afk.call('slot_start', { issue: B, thread_id: 'w2', provider: 'antigravity' })).isError).toBeFalsy()

    const third = await afk.call('slot_start', { issue: C, thread_id: 'w3', provider: 'antigravity' })
    expect(third.isError).toBe(true)
    expect(third.content[0]?.text).toMatch(/effective slot cap 2 is reached \(2 running\)/)
  })

  it('resumes a handed-over antigravity slot while Claude holds no_new_slots', async () => {
    const { as, afk, tick, antigravity } = await heldClaudeRung()
    const worker = await as('worker')
    const aquila = await as('direction')
    await afk.ok('status_tick', tick(-5, { slot_cap: 2, ...antigravity }))
    expect((await afk.call('slot_start', { issue: A, thread_id: 'w1', provider: 'antigravity' })).isError).toBeFalsy()
    await worker.ok('slot_await_ci', { issue: A, thread_id: 'w1', ref: PR })
    await afk.ok('status_tick', tick(12, { slot_cap: 2, ...antigravity }))
    await afk.ok('status_tick', tick(11, { slot_cap: 2, ...antigravity }))
    expect((await afk.ok('status_read')).pressure.budget_rung).toBe('no_new_slots')

    const result = await aquila.ok('slot_resume_ci', { issue: A, note: 'checks red: test' })

    expect(result).toMatchObject({ resumed: true, slot: { issue: A, state: 'running' } })
  })
})

describe('claude-api monthly credit cap (argus#286, config/2421)', () => {
  it('drops claude-api out of routing once its credit grant window has ended, even with no reading after', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    await afk.ok('status_tick', {
      ...base,
      provider_readings: {
        'claude-api': { used_percent: 20, resets_at: new Date(clock.now() + 2 * DAY).toISOString(), window_days: 31 },
      },
    })
    clock.advance(3 * DAY)

    const { pressure } = await afk.ok('status_read')
    expect(pressure.providers['claude-api']).toMatchObject({ in_routing: false, out_reason: 'expired' })
  })
})
