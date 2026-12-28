import { describe, expect, it } from 'vitest'

import { AFK_THREAD, AQUILA_THREAD, TOKENS, world } from './helpers.js'
import { DAY, HOUR, base } from './ladder-world.js'

/**
 * argus#444 characterization: `free_slot` stays quiet when every provider is out of routing, and still wakes
 * when one can take a start. Written against the behaviour at HEAD: no state tried woke `free_slot` with every
 * provider out. Claude is out (retry time set) in both cases.
 */

const check = (extra: Record<string, unknown> = {}) => ({
  role: 'afk',
  host: 'wsl2',
  thread_id: AFK_THREAD,
  directives_version: 'v1',
  needs_owner: [] as string[],
  window_used_percent: 20,
  takeable: 3,
  ...extra,
})

async function setup(readingsAt: (nowMs: number) => Record<string, unknown>) {
  const w = world()
  const afk = await w.as('afk')
  const aquila = await w.as('direction')
  await afk.ok('status_tick', { ...base, slot_cap: 4, window_used_percent: 20, provider_readings: readingsAt(w.clock.now()) })
  await aquila.ok('status_tick', { thread_id: AQUILA_THREAD, directives_version: 'v1', needs_owner: [], window_used_percent: 20 })
  const wake = (body: Record<string, unknown>) => w.post('/wake/check', body, TOKENS.afk)
  return { ...w, afk, wake }
}

describe('POST /wake/check: free_slot needs a provider that can take a start (argus#444)', () => {
  it('stays quiet when every provider is out of routing', async () => {
    const { wake } = await setup((now) => ({
      claude: { out_until: new Date(now + HOUR).toISOString() },
      codex: { used_percent: 95, resets_at: new Date(now + 2 * HOUR).toISOString() },
    }))
    expect((await wake(check())).body).toEqual({ wake: false, reason: 'quiet', recorded: true })
  })

  it('still wakes for free_slot when codex can take a start', async () => {
    const { wake } = await setup((now) => ({
      claude: { out_until: new Date(now + HOUR).toISOString() },
      codex: { used_percent: 10, resets_at: new Date(now + 3 * DAY).toISOString() },
    }))
    expect((await wake(check())).body).toMatchObject({ wake: true, reason: 'free_slot' })
  })
})
