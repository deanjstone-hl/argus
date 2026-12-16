import { describe, expect, it } from 'vitest'

import { AFK_THREAD, MINUTE, TOKENS, world } from './helpers.js'

/**
 * argus#265: a wake the loop-wake script settles without a model turn. The client posts the same
 * gate inputs with `settled_in_script: true`; the server records that quiet tick as the client's,
 * clears the pending wake, and so the thread is not counted as stalled.
 */
const modelTick = (thread_id: string, extra: Record<string, unknown> = {}) => ({
  thread_id,
  directives_version: 'v1',
  needs_owner: [] as string[],
  ...extra,
})

const check = (extra: Record<string, unknown> = {}) => ({
  role: 'afk',
  host: 'wsl2',
  thread_id: AFK_THREAD,
  directives_version: 'v1',
  needs_owner: [] as string[],
  window_used_percent: 20,
  takeable: 0,
  ...extra,
})

async function ticked() {
  const w = world()
  const afk = await w.as('afk')
  await afk.ok('status_tick', modelTick(AFK_THREAD, { slot_cap: 1, window_used_percent: 20 }))
  const wake = (body: Record<string, unknown>) => w.post('/wake/check', body, TOKENS.afk)
  return { ...w, afk, wake }
}

describe('POST /wake/check: a wake settled in script (argus#265)', () => {
  it('clears the pending wake and records the quiet tick as the client\'s, so the thread is not stalled', async () => {
    const { wake, afk, clock } = await ticked()
    clock.advance(30 * MINUTE)
    const needsOwner = ['deanjstone/argus#9']

    const raised = await wake(check({ needs_owner: needsOwner }))
    expect(raised.body).toMatchObject({ wake: true })

    clock.advance(15 * MINUTE)
    const settled = await wake(check({ needs_owner: needsOwner, settled_in_script: true }))
    expect(settled).toEqual({
      status: 200,
      body: { wake: false, reason: expect.stringMatching(/^settled:/), recorded: true },
    })
    const settledAt = clock.iso()

    clock.advance(15 * MINUTE)
    const status = await afk.ok('status_read')
    expect(status).toMatchObject({
      last_tick_at: settledAt,
      last_tick_recorded_by: 'client',
      liveness: { state: 'alive' },
    })
  })

  it('a later plain check finds no unanswered wake once the script has settled it', async () => {
    const { wake, clock } = await ticked()
    clock.advance(30 * MINUTE)
    const needsOwner = ['deanjstone/argus#9']
    await wake(check({ needs_owner: needsOwner }))

    clock.advance(15 * MINUTE)
    await wake(check({ needs_owner: needsOwner, settled_in_script: true }))

    clock.advance(15 * MINUTE)
    const next = await wake(check({ needs_owner: needsOwner }))
    expect(next).toEqual({ status: 200, body: { wake: false, reason: 'quiet', recorded: true } })
  })

  it('without the flag the same wake stays pending and the next check raises it again', async () => {
    const { wake, clock } = await ticked()
    clock.advance(30 * MINUTE)
    const needsOwner = ['deanjstone/argus#9']
    await wake(check({ needs_owner: needsOwner }))

    clock.advance(15 * MINUTE)
    const again = await wake(check({ needs_owner: needsOwner }))
    expect(again.body).toMatchObject({ wake: true, reason: 'changed:needs_owner' })
  })
})
