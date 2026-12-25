import { describe, expect, it } from 'vitest'

import { openStore } from '../src/store.js'

import { AFK_THREAD, AQUILA_THREAD, tempDbPath, testClock } from './helpers.js'

const DAY = 24 * 60 * 60_000

function setup() {
  const clock = testClock()
  const path = tempDbPath()
  const open = () => openStore({ path, now: clock.now, warn: () => {} })
  const store = open()
  store.leaseMove('direction', { role: 'afk', to_thread_id: AFK_THREAD })
  store.leaseMove('direction', { role: 'direction', to_thread_id: AQUILA_THREAD })
  const tick = (target = store) => target.statusTick('afk', { thread_id: AFK_THREAD, directives_version: 'v1', needs_owner: [] })
  return { clock, open, store, tick }
}

/** status_read keeps running tick counts instead of recounting the table, so each case reads more than once. */
describe('status_read tick counts', () => {
  it('drops a tick from last_7_days once it is over seven days old, and keeps it in all_time', () => {
    const { clock, store, tick } = setup()
    tick()
    clock.advance(DAY)
    tick()
    expect(store.statusRead('afk').ticks).toEqual({ last_7_days: { model: 2, client: 0 }, all_time: { model: 2, client: 0 } })
    clock.advance(6 * DAY)
    expect(store.statusRead('afk').ticks.last_7_days.model).toBe(2)
    clock.advance(1)
    expect(store.statusRead('afk').ticks).toEqual({ last_7_days: { model: 1, client: 0 }, all_time: { model: 2, client: 0 } })
    clock.advance(30 * DAY)
    tick()
    expect(store.statusRead('afk').ticks).toEqual({ last_7_days: { model: 1, client: 0 }, all_time: { model: 3, client: 0 } })
  })

  it('counts a tick another connection wrote after the first read', () => {
    const { open, store, tick } = setup()
    tick()
    expect(store.statusRead('afk').ticks.all_time.model).toBe(1)
    const other = open()
    tick(other)
    expect(store.statusRead('afk').ticks).toEqual({ last_7_days: { model: 2, client: 0 }, all_time: { model: 2, client: 0 } })
    other.close()
  })

  it('counts each role apart', () => {
    const { store, tick } = setup()
    tick()
    expect(store.statusRead('afk', 'direction').ticks.all_time.model).toBe(0)
    store.statusTick('direction', { thread_id: AQUILA_THREAD, directives_version: 'v1', needs_owner: [] })
    expect(store.statusRead('afk', 'direction').ticks.all_time.model).toBe(1)
    expect(store.statusRead('afk').ticks.all_time.model).toBe(1)
  })

  it('recounts when the clock steps back, so a tick back inside the window counts again', () => {
    const { clock, store, tick } = setup()
    tick()
    clock.advance(8 * DAY)
    expect(store.statusRead('afk').ticks.last_7_days.model).toBe(0)
    clock.advance(-2 * DAY)
    expect(store.statusRead('afk').ticks.last_7_days.model).toBe(1)
  })
})
