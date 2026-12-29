#!/usr/bin/env node
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { fileTicket, ghIssueCreator, ghIssueStateFetcher, refreshTickets } from './github.js'
import { openIndex, rebuildIndex } from './index-db.js'
import { rankTicketFiles, rankTickets, type PickContext } from './rank.js'
import { startService } from './service.js'
import { listTickets, newTicketId, setTicketNeedsOwner, writeTicket } from './store.js'
import { parseNeedsOwnerValue, TICKET_TYPES, type TicketType } from './ticket.js'

const USAGE = `usage: ticket <command> [options]

  new <title> --repo <owner/repo> --type <${TICKET_TYPES.join('|')}> [--body <text>]
  rank [--json] [--running-bugs N] [--running-repo owner/repo]...
                           print the pick order with each score breakdown (reads the files)
  needs-owner <id> <true|false>
                           set or clear the mark that the ticket waits on the owner
  rebuild                  rebuild the index database from the files
  file <id>                file a ticket to GitHub and write its issue URL back
  refresh [--dry-run] [--json]
                           refresh ticket file states from GitHub (needs gh auth)
  serve [--host H] [--port P]   read-only index service (needs a rebuilt index)

Options for every command:
  --dir <folder>   ticket folder (default: $TICKET_DIR)
  --db <file>      index database (default: <folder>/../index.db, or $TICKET_INDEX)
`

const ticketDirFrom = (value: string | undefined): string => {
  const folder = value ?? process.env['TICKET_DIR']
  if (!folder) throw new Error('no ticket folder: pass --dir or set TICKET_DIR')
  return resolve(folder)
}

const indexPathFrom = (value: string | undefined, ticketDir: string): string => {
  if (value) return resolve(value)
  if (process.env['TICKET_INDEX']) return resolve(process.env['TICKET_INDEX'])
  return join(ticketDir, '..', 'index.db')
}

const isTicketType = (value: string): value is TicketType =>
  (TICKET_TYPES as readonly string[]).includes(value)

const runNew = async (argv: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      repo: { type: 'string' },
      type: { type: 'string' },
      body: { type: 'string' },
    },
  })
  const title = positionals.join(' ').trim()
  if (title === '') throw new Error('new needs a title')
  if (!values.repo) throw new Error('new needs --repo <owner/repo>')
  if (!values.type || !isTicketType(values.type)) throw new Error(`new needs --type ${TICKET_TYPES.join('|')}`)

  const ticketDir = ticketDirFrom(values.dir)
  const id = newTicketId(title)
  await writeTicket(ticketDir, {
    ticket: {
      id,
      title,
      repo: values.repo,
      type: values.type,
      state: 'open',
      created: new Date().toISOString().slice(0, 10),
      pinned: false,
      held: false,
      unblocks: [],
      blocked_by: [],
    },
    body: values.body ?? '',
    extra: {},
  })
  process.stdout.write(`${id}\n`)
}

const parseRunningBugs = (raw: string | undefined): number => {
  if (raw === undefined) return 0
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--running-bugs must be a non-negative integer, got "${raw}"`)
  }
  return parsed
}

const runRank = async (argv: string[]): Promise<void> => {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      json: { type: 'boolean', default: false },
      'running-bugs': { type: 'string' },
      'running-repo': { type: 'string', multiple: true },
    },
  })
  const ticketDir = ticketDirFrom(values.dir)
  const context: PickContext = {
    runningBugs: parseRunningBugs(values['running-bugs']),
    runningRepos: values['running-repo'] ?? [],
  }
  const files = await listTickets(ticketDir)
  if (values.json) {
    const records = rankTicketFiles(files, { ticketDir, now: new Date(), context })
    process.stdout.write(`${JSON.stringify(records, null, 2)}\n`)
    return
  }
  const ranked = rankTickets(
    files.map((file) => file.ticket),
    new Date(),
    context,
  )
  if (ranked.length === 0) {
    process.stdout.write('nothing to pick\n')
    return
  }
  ranked.forEach((entry, index) => {
    const parts = entry.breakdown.filter((line) => line.points > 0).map((line) => `${line.factor} ${line.points}`)
    const pin = entry.ticket.pinned ? ' [pinned]' : ''
    process.stdout.write(`${index + 1}. ${entry.ticket.id}${pin} score ${entry.score} (${parts.join(', ') || 'no points'})\n`)
  })
}

const runNeedsOwner = async (argv: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { dir: { type: 'string' } },
  })
  const [id, value] = positionals
  if (!id) throw new Error('needs-owner needs a ticket id')
  if (value === undefined) throw new Error('needs-owner needs true or false')
  const needsOwner = parseNeedsOwnerValue(value)
  await setTicketNeedsOwner(ticketDirFrom(values.dir), id, needsOwner)
  process.stdout.write(`${id}: needs_owner ${needsOwner}\n`)
}

const runRebuild = async (argv: string[]): Promise<void> => {
  const { values } = parseArgs({
    args: argv,
    options: { dir: { type: 'string' }, db: { type: 'string' } },
  })
  const ticketDir = ticketDirFrom(values.dir)
  const dbPath = indexPathFrom(values.db, ticketDir)
  const count = await rebuildIndex({ ticketDir, dbPath, now: new Date() })
  process.stdout.write(`indexed ${count} pickable ticket(s) into ${dbPath}\n`)
}

const runFile = async (argv: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { dir: { type: 'string' } },
  })
  const id = positionals[0]
  if (!id) throw new Error('file needs a ticket id')
  const ticketDir = ticketDirFrom(values.dir)
  const url = await fileTicket({ ticketDir, id, create: ghIssueCreator })
  process.stdout.write(`${url}\n`)
}

const runRefresh = async (argv: string[]): Promise<void> => {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  })
  const ticketDir = ticketDirFrom(values.dir)
  const result = await refreshTickets({
    ticketDir,
    fetchStates: ghIssueStateFetcher,
    dryRun: values['dry-run'],
  })
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    for (const change of result.updated) {
      process.stdout.write(`${change.id}: ${change.from} -> ${change.to} (${change.issue})\n`)
    }
    for (const err of result.errors) {
      process.stderr.write(`ticket refresh: ${err.id} (${err.issue}): ${err.error}\n`)
    }
    process.stdout.write(
      `refreshed: checked ${result.checked}, updated ${result.updated.length}, skipped ${result.skipped}, errors ${result.errors.length}\n`,
    )
  }
  if (result.errors.length > 0) process.exitCode = 1
}

const runServe = async (argv: string[]): Promise<void> => {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      db: { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '3760' },
    },
  })
  const ticketDir = ticketDirFrom(values.dir)
  const dbPath = indexPathFrom(values.db, ticketDir)
  openIndex(dbPath).close()
  startService({ dbPath, host: values.host ?? '127.0.0.1', port: Number(values.port) })
  process.stdout.write(`ticket index service on ${values.host}:${values.port}\n`)
}

const main = async (): Promise<void> => {
  const [command, ...rest] = process.argv.slice(2)
  switch (command) {
    case 'new':
      return runNew(rest)
    case 'rank':
      return runRank(rest)
    case 'needs-owner':
      return runNeedsOwner(rest)
    case 'rebuild':
      return runRebuild(rest)
    case 'file':
      return runFile(rest)
    case 'refresh':
      return runRefresh(rest)
    case 'serve':
      return runServe(rest)
    default:
      process.stdout.write(USAGE)
      if (command !== undefined && command !== '--help') process.exitCode = 2
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`ticket: ${message}\n`)
  process.exitCode = 1
})
