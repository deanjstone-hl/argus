import { scoreTicket, type ScoreLine } from './score.js'
import type { Ticket } from './ticket.js'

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
