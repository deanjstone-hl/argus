import type { Ticket } from './ticket.js'

/** Owner's weights, 13 Dec 2026 (private/37). */
export const WEIGHTS = {
  efficiency: 40,
  security: 30,
  bug: 20,
  portfolio: 15,
  started_map: 10,
  unblocks: 3,
  unblocks_max: 15,
  age: 1,
  age_max: 10,
} as const

export interface ScoreLine {
  factor: string
  points: number
}

export interface ScoreResult {
  score: number
  breakdown: ScoreLine[]
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/** Whole weeks between the ticket's created date and now, never negative. */
const ageWeeks = (created: string, now: Date): number => {
  const createdMs = Date.parse(`${created}T00:00:00Z`)
  if (Number.isNaN(createdMs)) return 0
  return Math.max(0, Math.floor((now.getTime() - createdMs) / WEEK_MS))
}

/**
 * The weighted score with one breakdown line per factor, so the owner can see
 * why a ticket sits where it does. Every factor is always listed, zero or not.
 */
export const scoreTicket = (ticket: Ticket, now: Date): ScoreResult => {
  const efficiencyPoints =
    ticket.type === 'efficiency' && ticket.saves !== undefined ? WEIGHTS.efficiency : 0
  const securityPoints = ticket.type === 'security' ? WEIGHTS.security : 0
  const bugPoints = ticket.type === 'bug' ? WEIGHTS.bug : 0
  const portfolioPoints = ticket.portfolio === true ? WEIGHTS.portfolio : 0
  const startedMapPoints = ticket.part_of_started_map === true ? WEIGHTS.started_map : 0
  const unblocksPoints = Math.min(ticket.unblocks.length * WEIGHTS.unblocks, WEIGHTS.unblocks_max)
  const agePoints = Math.min(ageWeeks(ticket.created, now) * WEIGHTS.age, WEIGHTS.age_max)

  const breakdown: ScoreLine[] = [
    { factor: 'efficiency', points: efficiencyPoints },
    { factor: 'security', points: securityPoints },
    { factor: 'bug', points: bugPoints },
    { factor: 'portfolio', points: portfolioPoints },
    { factor: 'started_map', points: startedMapPoints },
    { factor: 'unblocks', points: unblocksPoints },
    { factor: 'age', points: agePoints },
  ]
  const score = breakdown.reduce((total, line) => total + line.points, 0)
  return { score, breakdown }
}
