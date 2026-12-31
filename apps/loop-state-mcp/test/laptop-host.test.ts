import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import { MIGRATIONS } from '../src/store.js'
import { AFK_THREAD, AQUILA_THREAD, MIGRATION_TEST_TIMEOUT_MS, tempDbPath, world } from './helpers.js'

/** argus-config#481: loop-state accepts a third host, `laptop`, beside `wsl2` and `homelab`. */
const modelTick = (thread_id: string, extra: Record<string, unknown> = {}) => ({
  thread_id,
  directives_version: 'v1',
  needs_owner: [] as string[],
  ...extra,
})

describe('laptop host', () => {
  it('lets a slot start on laptop and counts it against the total cap', async () => {
    const w = world()
    const afk = await w.as('afk')
    await afk.ok('status_tick', modelTick(AFK_THREAD, { slot_cap: 1 }))
    await afk.ok('slot_start', { issue: 'deanjstone/argus#900', thread_id: 'worker-900', host: 'laptop', caller_thread_id: AFK_THREAD })
    const second = await afk.call('slot_start', { issue: 'deanjstone/argus#901', thread_id: 'worker-901', host: 'wsl2', caller_thread_id: AFK_THREAD })
    expect(second.isError).toBe(true)
    expect(JSON.stringify(second)).toMatch(/slot cap/)
  })

  it('accepts laptop in host_caps and reports its room in status_read', async () => {
    const w = world()
    const afk = await w.as('afk')
    await afk.ok('status_tick', modelTick(AFK_THREAD, { slot_cap: 3, host_caps: { wsl2: 1, laptop: 1 } }))
    await afk.ok('slot_start', { issue: 'deanjstone/argus#902', thread_id: 'worker-902', host: 'laptop', caller_thread_id: AFK_THREAD })
    const status = await afk.ok('status_read')
    expect(status.slots.hosts.laptop).toEqual({ used: 1, cap: 1 })
  })

  it('takes the default host from the caller, not a fixed wsl2', async () => {
    const w = world()
    const afk = await w.as('afk')
    await afk.ok('status_tick', modelTick(AFK_THREAD, { slot_cap: 2 }))
    await afk.ok('slot_start', { issue: 'deanjstone/argus#903', thread_id: 'worker-903', caller_host: 'laptop', caller_thread_id: AFK_THREAD })
    expect((await afk.ok('slot_list', { full: true })).slots).toEqual([expect.objectContaining({ issue: 'deanjstone/argus#903', host: 'laptop' })])
  })

  it('names homelab as the only failover standby in the refusal', async () => {
    const w = world()
    const stranger = await w.as('direction', 'stranger-thread')
    const refused = await stranger.call('owner_thread_set', { host: 'laptop', thread_id: 'owner-l', caller_thread_id: 'stranger-thread', failover: true })
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused)).toMatch(/homelab is the only failover standby/)
  })

  it('migrates a db with existing slots, leases and owner chats unchanged, then takes laptop', async () => {
    const path = tempDbPath()
    const before = new DatabaseSync(path)
    const laptopMigration = MIGRATIONS.findIndex((step) => step.includes('CREATE TABLE owner_threads_v2'))
    for (const step of MIGRATIONS.slice(0, laptopMigration)) before.exec(step as string)
    before.exec(`PRAGMA user_version = ${laptopMigration}`)
    before.prepare("INSERT INTO slots (issue, thread_id, state, host, started_at, updated_at, ci_refs) VALUES ('deanjstone/argus#701', 'worker-1', 'running', 'homelab', 1, 1, '[\"x\"]')").run()
    before.prepare("INSERT INTO leases (role, thread_id, moved_at, primary_thread_id, primary_host) VALUES ('afk', ?, 1, ?, 'homelab')").run(AFK_THREAD, AFK_THREAD)
    before.prepare("INSERT INTO owner_threads (host, thread_id, set_at, last_turn_at) VALUES ('homelab', 'owner-h', 2, 3)").run()
    before.close()

    const { as } = world({ path, leases: {} })
    const afk = await as('afk')
    expect((await afk.ok('slot_list', { full: true })).slots).toEqual([expect.objectContaining({ issue: 'deanjstone/argus#701', state: 'running', host: 'homelab' })])
    expect((await afk.ok('lease_read')).leases.afk).toMatchObject({ thread_id: AFK_THREAD, primary_thread_id: AFK_THREAD, primary_host: 'homelab' })
    expect((await (await as('direction')).ok('lease_read')).owner_threads.homelab).toBe('owner-h')

    const upgraded = new DatabaseSync(path)
    expect(Number((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(MIGRATIONS.length)
    expect(upgraded.prepare('SELECT ci_refs FROM slots WHERE issue = ?').get('deanjstone/argus#701')).toEqual({ ci_refs: '["x"]' })
    expect(upgraded.prepare('SELECT last_turn_at FROM owner_threads WHERE host = ?').get('homelab')).toEqual({ last_turn_at: 3 })
    upgraded.prepare("INSERT INTO owner_threads (host, thread_id, set_at) VALUES ('laptop', 'owner-l', 4)").run()
    upgraded.close()
  }, MIGRATION_TEST_TIMEOUT_MS)
})
