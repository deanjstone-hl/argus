import type { Ticket, TicketFile } from './ticket.js'

const ISSUE_URL_PATTERN =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9]\d*)(?:\/?(?:[#?].*)?)?$/
const ISSUE_REF_PATTERN = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/

export interface ParsedIssueRef {
  owner: string
  repo: string
  number: number
  /** Preserves owner/repo casing from input, as `owner/repo#number`. */
  ref: string
  /** Lowercased comparison key `owner/repo#number`. */
  key: string
  /** Canonical GitHub URL `https://github.com/owner/repo/issues/number`. */
  url: string
}

const buildParsed = (owner: string, repo: string, numberText: string): ParsedIssueRef => ({
  owner,
  repo,
  number: Number(numberText),
  ref: `${owner}/${repo}#${numberText}`,
  key: `${owner.toLowerCase()}/${repo.toLowerCase()}#${numberText}`,
  url: `https://github.com/${owner}/${repo}/issues/${numberText}`,
})

/** Parses a GitHub issue URL (not a PR URL) into its owner, repo, number and canonical forms. */
export const parseIssueUrl = (url: string): ParsedIssueRef | null => {
  const match = ISSUE_URL_PATTERN.exec(url.trim())
  if (!match) return null
  return buildParsed(match[1]!, match[2]!, match[3]!)
}

/** Parses either a GitHub issue URL or `owner/repo#number`. */
export const parseIssueRef = (value: string): ParsedIssueRef | null => {
  const trimmed = value.trim()
  const fromUrl = parseIssueUrl(trimmed)
  if (fromUrl) return fromUrl
  const match = ISSUE_REF_PATTERN.exec(trimmed)
  if (!match) return null
  return buildParsed(match[1]!, match[2]!, match[3]!)
}

/** The `owner/repo#number` reference for a ticket's `issue:` URL, or null when store-only. */
export const ticketIssueRef = (ticket: Pick<Ticket, 'issue'>): string | null => {
  if (!ticket.issue) return null
  return parseIssueUrl(ticket.issue)?.ref ?? null
}

/** The loop-state slot key for a ticket: `owner/repo#number` when filed, else `ticket:<id>`. */
export const ticketSlotKey = (ticket: Pick<Ticket, 'id' | 'issue'>): string => {
  return ticketIssueRef(ticket) ?? `ticket:${ticket.id}`
}

/** True when the ticket carries an `issue:` URL referring to the same GitHub issue (case-insensitive). */
export const matchesGithubIssue = (ticket: Pick<Ticket, 'issue'>, issueRefOrUrl: string): boolean => {
  if (!ticket.issue) return false
  const left = parseIssueUrl(ticket.issue)
  const right = parseIssueRef(issueRefOrUrl)
  if (!left || !right) return false
  return left.key === right.key
}

/** Finds the ticket file whose `issue:` URL matches the given GitHub issue ref or URL. */
export const findTicketByIssue = (
  files: readonly TicketFile[],
  issueRefOrUrl: string,
): TicketFile | undefined => {
  return files.find((file) => matchesGithubIssue(file.ticket, issueRefOrUrl))
}
