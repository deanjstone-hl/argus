import { DatabaseSync } from 'node:sqlite'
import { rename, rm } from 'node:fs/promises'

import { ticketIssueRef, ticketSlotKey } from './issue-ref.js'
import { rankTickets, type PickContext } from './rank.js'
import { listTickets } from './store.js'

export interface IndexRow {
  position: number
  id: string
  slot_key: string
  title: string
  repo: string
  type: string
  state: string
  pinned: boolean
  needs_owner: boolean
  score: number
  /** JSON array of {factor, points}. */
  breakdown: string
  issue: string | null
  issue_ref: string | null
}

export interface OpenIndex {
  rank: () => IndexRow[]
  close: () => void
}

const SCHEMA = `
  CREATE TABLE ranked (
    position INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    slot_key TEXT NOT NULL,
    title TEXT NOT NULL,
    repo TEXT NOT NULL,
    type TEXT NOT NULL,
    state TEXT NOT NULL,
    pinned INTEGER NOT NULL,
    needs_owner INTEGER NOT NULL,
    score INTEGER NOT NULL,
    breakdown TEXT NOT NULL,
    issue TEXT,
    issue_ref TEXT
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
      'INSERT INTO ranked (position, id, slot_key, title, repo, type, state, pinned, needs_owner, score, breakdown, issue, issue_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    ranked.forEach((entry, index) => {
      insert.run(
        index + 1,
        entry.ticket.id,
        ticketSlotKey(entry.ticket),
        entry.ticket.title,
        entry.ticket.repo,
        entry.ticket.type,
        entry.ticket.state,
        entry.ticket.pinned ? 1 : 0,
        entry.ticket.needs_owner === true ? 1 : 0,
        entry.score,
        JSON.stringify(entry.breakdown),
        entry.ticket.issue ?? null,
        ticketIssueRef(entry.ticket),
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
    'SELECT position, id, slot_key, title, repo, type, state, pinned, needs_owner, score, breakdown, issue, issue_ref FROM ranked ORDER BY position',
  )
  return {
    rank: () =>
      (select.all() as Array<Omit<IndexRow, 'pinned' | 'needs_owner'> & { pinned: number; needs_owner: number }>).map(
        ({ needs_owner, pinned, ...row }) => ({
          ...row,
          pinned: pinned === 1,
          needs_owner: needs_owner === 1,
        }),
      ),
    close: () => db.close(),
  }
}
