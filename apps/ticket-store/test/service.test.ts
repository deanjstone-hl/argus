import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createRankHandler } from '../src/service.js'
import { rebuildIndex } from '../src/index-db.js'
import { writeTicket } from '../src/store.js'

const NOW = new Date('2026-12-14T00:00:00Z')

let dir: string
let dbPath: string
let server: Server
let base: string

const listen = (handler: ReturnType<typeof createRankHandler>): Promise<void> =>
  new Promise((resolve) => {
    server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('no port')
      base = `http://127.0.0.1:${address.port}`
      resolve()
    })
  })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ticket-service-'))
  dbPath = join(dir, 'index.db')
})

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  await rm(dir, { recursive: true, force: true })
})

describe('index service', () => {
  it('reports the index missing until it is rebuilt', async () => {
    await listen(createRankHandler(dbPath))
    const response = await fetch(`${base}/health`)
    expect(response.status).toBe(503)
  })

  it('serves the pick order with breakdowns after a rebuild', async () => {
    await writeTicket(dir, {
      ticket: {
        id: 'sec-ffffff',
        title: 'Security fix',
        repo: 'deanjstone/argus',
        type: 'security',
        state: 'open',
        created: '2026-12-14',
        pinned: false,
        held: false,
        unblocks: [],
        blocked_by: [],
      },
      body: '',
      extra: {},
    })
    await rebuildIndex({ ticketDir: dir, dbPath, now: NOW })
    await listen(createRankHandler(dbPath))

    const response = await fetch(`${base}/rank`)
    expect(response.status).toBe(200)
    const rows = (await response.json()) as Array<{ id: string; score: number; breakdown: Array<{ factor: string }> }>
    expect(rows.map((row) => row.id)).toEqual(['sec-ffffff'])
    expect(rows[0]?.score).toBe(30)
    expect(rows[0]?.breakdown[1]?.factor).toBe('security')
  })

  it('refuses a write method', async () => {
    await listen(createRankHandler(dbPath))
    const response = await fetch(`${base}/rank`, { method: 'POST' })
    expect(response.status).toBe(405)
  })
})
