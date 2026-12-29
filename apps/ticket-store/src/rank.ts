import { ticketIssueRef, ticketSlotKey } from './issue-ref.js'
import { scoreTicket, type ScoreLine } from './score.js'
import { ticketPath } from './store.js'
import type { BudgetExempt, Saves, Ticket, TicketFile, TicketState, TicketType } from './ticket.js'

export interface PickContext {
  /** Bug tickets already running. The picker takes no second bug while this is above zero. */
  runningBugs: number
  /** Repos with a worker running now. Their tickets sort after repos with none, on equal scores. */
  runningRepos: string[]
}

export interface RankedTicket {
  ticket: Ticket
  score: number
  breakdown: ScoreLine[]
}

/** Machine-readable entry for a picker (`ticket rank --json`): identity, GitHub link, briefing text and score. */
export interface RankedTicketRecord {
  position: number
  id: string
  slot_key: string
  title: string
  repo: string
  type: TicketType
  state: TicketState
  created: string
  pinned: boolean
  /** True while the ticket waits on the owner. Ranked as usual: the mark tells a picker what it is waiting on. */
  needs_owner: boolean
  score: number
  breakdown: ScoreLine[]
  issue: string | null
  issue_ref: string | null
  file: string
  body: string
  parent: string | null
  blocked_by: string[]
  unblocks: string[]
  portfolio: boolean
  part_of_started_map: boolean
  budget_exempt: BudgetExempt | null
  saves: Saves | null
  extra: Record<string, unknown>
}

const NO_CONTEXT: PickContext = { runningBugs: 0, runningRepos: [] }

/**
 * One queue: pinned tickets first, then the weighted score, highest first.
 * Held and closed tickets are left out, and so is a ticket blocked by an open one.
 * A repo with no running worker goes ahead on an equal score. The one-bug rule
 * drops bug tickets while a bug runs.
 */
export const rankTickets = (
  tickets: Ticket[],
  now: Date,
  context: PickContext = NO_CONTEXT,
): RankedTicket[] => {
  const openIds = new Set(tickets.filter((ticket) => ticket.state !== 'closed').map((ticket) => ticket.id))
  const runningRepos = new Set(context.runningRepos)

  const eligible = tickets.filter((ticket) => {
    if (ticket.state === 'closed' || ticket.held) return false;
    if (ticket.blocked_by.some((id) => openIds.has(id))) return false;
    if (ticket.type === 'bug' && context.runningBugs > 0) return false;
    return true;
  })

  const ranked = eligible.map((ticket) => {
    const { score, breakdown } = scoreTicket(ticket, now)
    return { ticket, score, breakdown }
  })

  ranked.sort((left, right) => {
    if (left.ticket.pinned !== right.ticket.pinned) return left.ticket.pinned ? -1 : 1
    if (left.score !== right.score) return right.score - left.score
    const leftBusy = runningRepos.has(left.ticket.repo) ? 1 : 0
    const rightBusy = runningRepos.has(right.ticket.repo) ? 1 : 0
    if (leftBusy !== rightBusy) return leftBusy - rightBusy
    return left.ticket.id.localeCompare(right.ticket.id)
  })
  return ranked
}

/** Ranks ticket files and projects each entry into the JSON shape a picker needs to deduplicate and brief a worker. */
export const rankTicketFiles = (
  files: TicketFile[],
  options: { ticketDir: string; now: Date; context?: PickContext },
): RankedTicketRecord[] => {
  const byId = new Map(files.map((file) => [file.ticket.id, file]))
  const ranked = rankTickets(
    files.map((file) => file.ticket),
    options.now,
    options.context,
  )
  return ranked.map((entry, index) => {
    const file = byId.get(entry.ticket.id)
    return {
      position: index + 1,
      id: entry.ticket.id,
      slot_key: ticketSlotKey(entry.ticket),
      title: entry.ticket.title,
      repo: entry.ticket.repo,
      type: entry.ticket.type,
      state: entry.ticket.state,
      created: entry.ticket.created,
      pinned: entry.ticket.pinned,
      needs_owner: entry.ticket.needs_owner === true,
      score: entry.score,
      breakdown: entry.breakdown,
      issue: entry.ticket.issue ?? null,
      issue_ref: ticketIssueRef(entry.ticket),
      file: ticketPath(options.ticketDir, entry.ticket.id),
      body: (file?.body ?? '').trim(),
      parent: entry.ticket.parent ?? null,
      blocked_by: entry.ticket.blocked_by,
      unblocks: entry.ticket.unblocks,
      portfolio: entry.ticket.portfolio === true,
      part_of_started_map: entry.ticket.part_of_started_map === true,
      budget_exempt: entry.ticket.budget_exempt ?? null,
      saves: entry.ticket.saves ?? null,
      extra: file?.extra ?? {},
    }
  })
}
