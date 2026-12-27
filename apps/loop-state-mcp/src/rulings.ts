/**
 * Pure helpers for owner rulings (argus#409): text matching, the reply budget and the secret guard.
 * The store owns the table and the writes; nothing here touches the db.
 */

/** A lookup reply holds at most this many matches and this many characters of matches. */
export const RULING_MATCH_LIMIT = 3
export const RULING_REPLY_CHARACTERS = 800

/** Refuses text that looks like a credential: a ruling holds a summary and a link, never a secret. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\baest_[A-Za-z0-9_-]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i,
]

export const containsSecret = (value: string): boolean => SECRET_PATTERNS.some((pattern) => pattern.test(value))

/** Lower case, punctuation as spaces, runs of space collapsed: the form two questions are compared in. */
export const normaliseRulingText = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

/** The distinct words of a free-text query, short ones dropped: "a", "to" and "is" match everything. */
export const queryTerms = (query: string): string[] => [
  ...new Set(normaliseRulingText(query).split(' ').filter((term) => term.length >= 3)),
]

/**
 * Whether `text` carries enough of the query's words to count as a similar match: at least half of
 * them, and at least one. A one-word query must appear whole.
 */
export const isSimilarText = (terms: readonly string[], text: string): boolean => {
  if (terms.length === 0) return false
  const haystack = ` ${normaliseRulingText(text)} `
  const hits = terms.filter((term) => haystack.includes(` ${term}`)).length
  return hits >= Math.max(1, Math.ceil(terms.length / 2))
}

export interface RulingReplyEntry {
  match: 'exact' | 'similar'
  scope: { kind: 'issue' | 'repo' | 'global'; value: string | null }
  question: string
  ruling: string
  source_link: string
  decided_at: string
  expires_at: string | null
  re_raise_condition: string | null
}

const jsonLength = (entries: readonly RulingReplyEntry[]): number => JSON.stringify(entries).length

/**
 * Fits the matches into the reply: at most RULING_MATCH_LIMIT entries and RULING_REPLY_CHARACTERS of
 * JSON. Entries that do not fit are dropped from the end, but the first match is always kept: a
 * full-size ruling (question, ruling, re-raise condition and link at their limits) is larger than
 * RULING_REPLY_CHARACTERS on its own, and a lookup must never hide a ruling it matched.
 */
export const fitRulingReply = (entries: readonly RulingReplyEntry[]): RulingReplyEntry[] => {
  const fitted = entries.slice(0, RULING_MATCH_LIMIT)
  while (fitted.length > 1 && jsonLength(fitted) > RULING_REPLY_CHARACTERS) fitted.pop()
  return fitted
}

export const RULING_QUESTION_LIMIT = 200
export const RULING_TEXT_LIMIT = 300
