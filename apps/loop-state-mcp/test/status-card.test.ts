import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import { MIGRATIONS } from '../src/store.js'
import { AFK_THREAD, AQUILA_THREAD, MIGRATION_TEST_TIMEOUT_MS, MINUTE, TOKENS, tempDbPath, text, world } from './helpers.js'
import { DAY, HOUR, base } from './ladder-world.js'

/**
 * Status card figures and per-provider usage written by Ops Manager on the tick,
 * read back from status_read, chat context size excluded, and hub reporter role check (argus#230).
 */

describe('status_card: write, read back, and persistence', () => {
  it('returns status_card null before any card figures are written', async () => {
    const { as } = world()
    const afk = await as('afk')
    expect((await afk.ok('status_read')).status_card).toBeNull()

    await afk.ok('status_tick', { ...base, slot_cap: 2 })
    expect((await afk.ok('status_read')).status_card).toBeNull()
  })

  it('writes status_card and per-provider usage via status_tick, reads them back with age_seconds, and survives restart', async () => {
    const { as, clock, restart } = world()
    const afk = await as('afk')
    const claudeReset = new Date(clock.now() + 4 * DAY).toISOString()
    const claudeWindowReset = new Date(clock.now() + 3 * HOUR).toISOString()
    const codexReset = new Date(clock.now() + 5 * DAY).toISOString()
    const codexWindowReset = new Date(clock.now() + 4 * HOUR).toISOString()

    await afk.ok('status_tick', {
      ...base,
      slot_cap: 3,
      window_used_percent: 42,
      provider_readings: {
        claude: { used_percent: 38, resets_at: claudeReset, window_used_percent: 42, window_resets_at: claudeWindowReset },
        codex: { used_percent: 21, resets_at: codexReset, window_used_percent: 18, window_resets_at: codexWindowReset },
      },
      status_card: {
        source_host: 'wsl2',
        summary: '2/3 slots running, 4 W1 open',
        figures: {
          w1_open: 4,
          w2_open: 11,
          takeable: 3,
          promotions_pending: 1,
          ci_red: 0,
          queue_healthy: true,
        },
      },
    })
    const recordedAt = clock.iso()

    clock.advance(10 * MINUTE)
    restart()

    const status = await (await as('afk')).ok('status_read')
    expect(status.status_card).toEqual({
      source_host: 'wsl2',
      summary: '2/3 slots running, 4 W1 open',
      figures: {
        w1_open: 4,
        w2_open: 11,
        takeable: 3,
        promotions_pending: 1,
        ci_red: 0,
        queue_healthy: true,
      },
      recorded_at: recordedAt,
      age_seconds: 10 * 60,
    })
    expect(status.pressure.providers.claude).toMatchObject({
      provider: 'claude',
      used_percent: 38,
      resets_at: claudeReset,
      window_used_percent: 42,
      window_resets_at: claudeWindowReset,
    })
    expect(status.pressure.providers.codex).toMatchObject({
      provider: 'codex',
      used_percent: 21,
      resets_at: codexReset,
      window_used_percent: 18,
      window_resets_at: codexWindowReset,
    })
  })

  it('carries forward the last status_card when omitted on status_tick, tick_gate, and POST /wake/check, and updates it when supplied', async () => {
    const { as, clock, post } = world()
    const afk = await as('afk')

    await afk.ok('status_tick', {
      ...base,
      slot_cap: 2,
      window_used_percent: 20,
      status_card: {
        source_host: 'wsl2',
        figures: { w1_open: 5, takeable: 2 },
      },
    })
    const firstRecordedAt = clock.iso()

    // Quiet tick via tick_gate omitting status_card keeps the last card figures intact.
    clock.advance(5 * MINUTE)
    const quiet = await afk.ok('tick_gate', { ...base, window_used_percent: 20 })
    expect(quiet).toMatchObject({ changed: false, recorded: true })
    expect((await afk.ok('status_read')).status_card).toEqual({
      source_host: 'wsl2',
      summary: null,
      figures: { w1_open: 5, takeable: 2 },
      recorded_at: firstRecordedAt,
      age_seconds: 5 * 60,
    })

    // Quiet tick via tick_gate supplying fresh status_card updates it without waking.
    clock.advance(5 * MINUTE)
    const updatedAt = clock.iso()
    const quietUpdate = await afk.ok('tick_gate', {
      ...base,
      window_used_percent: 20,
      status_card: {
        source_host: 'wsl2',
        figures: { w1_open: 4, takeable: 1 },
      },
    })
    expect(quietUpdate).toMatchObject({ changed: false, recorded: true })
    expect((await afk.ok('status_read')).status_card).toEqual({
      source_host: 'wsl2',
      summary: null,
      figures: { w1_open: 4, takeable: 1 },
      recorded_at: updatedAt,
      age_seconds: 0,
    })

    // POST /wake/check supplying status_card and per-provider window usage records both on a quiet tick.
    clock.advance(5 * MINUTE)
    const wakeAt = clock.iso()
    const res = await post(
      '/wake/check',
      {
        role: 'afk',
        host: 'wsl2',
        thread_id: AFK_THREAD,
        directives_version: 'v1',
        needs_owner: [],
        window_used_percent: 20,
        takeable: 0,
        provider_readings: {
          antigravity: { window_used_percent: 35, window_resets_at: new Date(clock.now() + 2 * HOUR).toISOString() },
        },
        status_card: {
          source_host: 'wsl2',
          summary: 'all quiet',
          figures: { w1_open: 3 },
        },
      },
      TOKENS.afk,
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ wake: false, reason: 'quiet', recorded: true })

    const after = await afk.ok('status_read')
    expect(after.status_card).toEqual({
      source_host: 'wsl2',
      summary: 'all quiet',
      figures: { w1_open: 3 },
      recorded_at: wakeAt,
      age_seconds: 0,
    })
    expect(after.pressure.providers.antigravity).toMatchObject({
      provider: 'antigravity',
      used_percent: null,
      resets_at: null,
      window_used_percent: 35,
    })

    // A later status_tick omitting status_card keeps the last figures (e.g. during outage / older caller).
    clock.advance(5 * MINUTE)
    await afk.ok('status_tick', { ...base, slot_cap: 2, window_used_percent: 20 })
    expect((await afk.ok('status_read')).status_card).toEqual({
      source_host: 'wsl2',
      summary: 'all quiet',
      figures: { w1_open: 3 },
      recorded_at: wakeAt,
      age_seconds: 5 * 60,
    })
  })

  it('stores status_card per role so direction and afk do not overwrite each other', async () => {
    const { as } = world()
    const afk = await as('afk')
    const direction = await as('direction')

    await afk.ok('status_tick', {
      ...base,
      status_card: { source_host: 'wsl2', figures: { w1_open: 6 } },
    })
    await direction.ok('status_tick', {
      thread_id: AQUILA_THREAD,
      directives_version: 'v1',
      needs_owner: [],
      status_card: { source_host: 'homelab', figures: { pending_owner: 2 } },
    })

    expect((await afk.ok('status_read', { role: 'afk' })).status_card?.figures).toEqual({ w1_open: 6 })
    expect((await afk.ok('status_read', { role: 'direction' })).status_card?.figures).toEqual({ pending_owner: 2 })
  })
})

describe('status_card and per-provider usage validation', () => {
  it('refuses chat context size keys in status_card so context size stays in the chat line', async () => {
    const { as } = world()
    const afk = await as('afk')

    for (const forbidden of ['context_size', 'context_percent', 'context_tokens', 'context', 'chat_context_percent', 'window_context']) {
      const res = await afk.call('status_tick', {
        ...base,
        status_card: { figures: { w1_open: 3, [forbidden]: 48 } },
      })
      expect(res.isError, forbidden).toBe(true)
      expect(text(res)).toMatch(/context/i)
    }

    // Strict schema also rejects top-level context_size on status_card.
    const topLevel = await afk.call('status_tick', {
      ...base,
      status_card: { figures: { w1_open: 3 }, context_size: 48 },
    })
    expect(topLevel.isError).toBe(true)
  })

  it('refuses malformed status_card inputs and malformed provider window readings', async () => {
    const { as, clock } = world()
    const afk = await as('afk')

    for (const badCard of [
      {},
      { figures: {} },
      { figures: { 'Bad Key': 1 } },
      { figures: { w1_open: 1 }, recorded_at: 'not-a-date' },
      { figures: { w1_open: 1 }, summary: '   ' },
    ]) {
      const res = await afk.call('status_tick', { ...base, status_card: badCard })
      expect(res.isError, JSON.stringify(badCard)).toBe(true)
    }

    for (const badProvider of [
      { codex: { window_used_percent: 101 } },
      { codex: { window_used_percent: -1 } },
      { codex: { window_resets_at: new Date(clock.now() + HOUR).toISOString() } },
      { codex: { window_used_percent: 25, window_resets_at: 'not-a-date' } },
    ]) {
      const res = await afk.call('status_tick', { ...base, provider_readings: badProvider })
      expect(res.isError, JSON.stringify(badProvider)).toBe(true)
    }

    // Contradicting claude window_used_percent against top-level window_used_percent is refused.
    const contradiction = await afk.call('status_tick', {
      ...base,
      window_used_percent: 40,
      provider_readings: { claude: { window_used_percent: 55 } },
    })
    expect(contradiction.isError).toBe(true)
    expect(text(contradiction)).toMatch(/contradicts/i)
  })
})

describe('hub reporter role check for status_read', () => {
  it('lets worker (lowest-privilege role), afk, and direction read status_card and providers via status_read', async () => {
    const { as, clock } = world()
    const afk = await as('afk')
    const direction = await as('direction')
    const worker = await as('worker')

    await afk.ok('status_tick', {
      ...base,
      slot_cap: 3,
      window_used_percent: 25,
      provider_readings: {
        claude: { used_percent: 30, resets_at: new Date(clock.now() + 4 * DAY).toISOString(), window_used_percent: 25 },
      },
      status_card: {
        source_host: 'wsl2',
        summary: 'healthy',
        figures: { w1_open: 2, takeable: 1 },
      },
    })

    for (const caller of [worker, afk, direction]) {
      const status = await caller.ok('status_read')
      expect(status.status_card).toMatchObject({
        source_host: 'wsl2',
        summary: 'healthy',
        figures: { w1_open: 2, takeable: 1 },
      })
      expect(status.pressure.providers.claude).toMatchObject({
        used_percent: 30,
        window_used_percent: 25,
      })
    }

    // Worker can also read direction's status and slot_list, but cannot write status_card via status_tick or /wake/check.
    await direction.ok('status_tick', {
      thread_id: AQUILA_THREAD,
      directives_version: 'v1',
      needs_owner: [],
      status_card: { source_host: 'homelab', figures: { pending_owner: 1 } },
    })
    expect((await worker.ok('status_read', { role: 'direction' })).status_card?.figures).toEqual({ pending_owner: 1 })
    expect((await worker.ok('slot_list')).slots).toEqual([])
  })

  it('refuses worker writes and unauthenticated callers', async () => {
    const { as, connect, post } = world()
    const worker = await as('worker')

    const tick = await worker.call('status_tick', {
      ...base,
      status_card: { figures: { w1_open: 1 } },
    })
    expect(tick.isError).toBe(true)

    const wake = await post(
      '/wake/check',
      {
        role: 'afk',
        host: 'wsl2',
        thread_id: AFK_THREAD,
        directives_version: 'v1',
        needs_owner: [],
        status_card: { figures: { w1_open: 1 } },
      },
      TOKENS.worker,
    )
    expect(wake.status).toBe(403)

    await expect(connect(null)).rejects.toThrow()
    await expect(connect('invalid-token-0123456789abcdef')).rejects.toThrow()
  })
})

describe('status_card schema migration', () => {
  it(
    'upgrades a db from the previous schema version, adding status_card and provider window columns',
    async () => {
      const path = tempDbPath()
      const previous = new DatabaseSync(path)
      for (const step of MIGRATIONS.slice(0, MIGRATIONS.length - 1)) previous.exec(step as string)
      previous.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`)
      previous
        .prepare(
          "INSERT INTO provider_readings (provider, used_percent, resets_at, recorded_at) VALUES ('codex', 20, ?, ?)",
        )
        .run(Date.parse('2026-10-22T00:00:00Z'), Date.parse('2026-10-18T00:00:00Z'))
      previous.close()

      const { as } = world({ path })
      const worker = await as('worker')
      const status = await worker.ok('status_read')
      expect(status.status_card).toBeNull()
      expect(status.pressure.providers.codex).toMatchObject({
        provider: 'codex',
        used_percent: 20,
        window_used_percent: null,
        window_resets_at: null,
      })
    },
    MIGRATION_TEST_TIMEOUT_MS,
  )
})
