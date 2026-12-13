import { DatabaseSync } from 'node:sqlite'
import { rename, rm } from 'node:fs/promises'

import { rankTickets, type PickContext } from './rank.js'
import { listTickets } from './store.js'

export interface IndexRow {
  position: number
  id: string
  title: string
  repo: string
  type: string
  state: string
  pinned: boolean
  score: number
  /** JSON array of {factor, points}. */
  breakdown: string
}

export interface OpenIndex {
  rank: () => IndexRow[]
  close: () => void
}

const SCHEMA = `
  CREATE TABLE ranked (
    position INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    repo TEXT NOT NULL,
    type TEXT NOT NULL,
    state TEXT NOT NULL,
    pinned INTEGER NOT NULL,
    score INTEGER NOT NULL,
    breakdown TEXT NOT NULL
  );
`

/**
 * Rebuilds the index from the ticket files. The files are the record: the index is
 * built in a temp file and renamed over the old one, so a rebuild never leaves a
 * half-written database, and dropping the file and rebuilding loses nothing.
 */
export const rebuildIndex = async (options: {
  ticketDir: string
  dbPath: string
  now: Date
  context?: PickContext
}): Promise<number> => {
  const files = await listTickets(options.ticketDir)
  const ranked = rankTickets(
    files.map((file) => file.ticket),
    options.now,
    options.context,
  )

  const temp = `${options.dbPath}.building`
  await rm(temp, { force: true })
  const db = new DatabaseSync(temp)
  try {
    db.exec(SCHEMA)
    const insert = db.prepare(
      'INSERT INTO ranked (position, id, title, repo, type, state, pinned, score, breakdown) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    ranked.forEach((entry, index) => {
      insert.run(
        index + 1,
        entry.ticket.id,
        entry.ticket.title,
        entry.ticket.repo,
        entry.ticket.type,
        entry.ticket.state,
        entry.ticket.pinned ? 1 : 0,
        entry.score,
        JSON.stringify(entry.breakdown),
      )
    })
  } finally {
    db.close()
  }
  await rename(temp, options.dbPath)
  return ranked.length
}

export const openIndex = (dbPath: string): OpenIndex => {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const select = db.prepare(
    'SELECT position, id, title, repo, type, state, pinned, score, breakdown FROM ranked ORDER BY position',
  )
  return {
    rank: () =>
      (select.all() as Array<Omit<IndexRow, 'pinned'> & { pinned: number }>).map((row) => ({
        ...row,
        pinned: row.pinned === 1,
      })),
    close: () => db.close(),
  }
}
