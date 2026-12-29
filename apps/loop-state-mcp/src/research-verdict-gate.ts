import { execFileSync } from 'node:child_process'

/**
 * argus#473: the research verdict gate `child_close` runs before it closes a ledger child. Port of
 * config's `hooks/research-verdict-gate.py check` (config#2602): an adopt or adapt verdict is the
 * owner's build decision, so it must sit in the owner's queue (`needs:owner`, or an `owner answered:`
 * record newer than the verdict) before the child can close. A pass verdict, a non-research issue
 * and an issue with no verdict are never held.
 */

export interface IssueComment {
  body: string
  createdAt: string
}

export interface IssueFacts {
  labels: string[]
  comments: IssueComment[]
}

export type IssueReading = { ok: true; issue: IssueFacts } | { ok: false; reason: string }

export interface GateJudgement {
  flagged: boolean
  line: string
}

const ISSUE_REF = /^([\w.-]+\/[\w.-]+)#(\d+)$/
const VERDICT_LINE = /\bverdict:\s*(adopt|adapt|pass)\b/gi
const OWNER_RECORD = /^\s*owner answered:/i
const RESEARCH_LABEL = 'wayfinder:research'
const NEEDS_OWNER_LABEL = 'needs:owner'
const FLAGGED_VERDICTS = ['adopt', 'adapt']
const GH_TIMEOUT_MS = 15_000

/** True for an `owner/repo#N` reference, the only kind a GitHub issue can be read by. */
export function isGithubIssueRef(ref: string): boolean {
  return ISSUE_REF.test(ref)
}

/**
 * The verdict named by the last `Verdict: adopt|adapt|pass` in a body, lower-cased, or null.
 * A body may carry several verdict lines; the last one wins, as in the config hook.
 */
function verdictIn(body: string): string | null {
  const last = [...body.matchAll(VERDICT_LINE)].at(-1)
  return last?.[1]?.toLowerCase() ?? null
}

function firstLine(body: string): string {
  return body.split('\n').find((line) => line.trim() !== '') ?? ''
}

/** The newest comment that carries a verdict line, as (time in ms, verdict), or null. */
function latestVerdict(comments: IssueComment[]): { at: number; verdict: string } | null {
  let latest: { at: number; verdict: string } | null = null
  for (const comment of comments) {
    const verdict = verdictIn(comment.body)
    if (verdict === null) continue
    const at = Date.parse(comment.createdAt)
    if (latest === null || at > latest.at || (at === latest.at && verdict > latest.verdict)) latest = { at, verdict }
  }
  return latest
}

function ownerAnsweredAfter(comments: IssueComment[], at: number): boolean {
  return comments.some((comment) => OWNER_RECORD.test(firstLine(comment.body)) && Date.parse(comment.createdAt) > at)
}

/** Judge one issue read from GitHub: flagged when its latest verdict is adopt or adapt with nothing in the owner queue. */
export function judgeResearchVerdict(ref: string, issue: IssueFacts): GateJudgement {
  const labels = new Set(issue.labels)
  if (!labels.has(RESEARCH_LABEL)) return { flagged: false, line: `${ref}: not a research issue (no ${RESEARCH_LABEL}); nothing to gate` }
  const latest = latestVerdict(issue.comments)
  if (latest === null) return { flagged: false, line: `${ref}: no verdict comment; nothing to gate` }
  if (!FLAGGED_VERDICTS.includes(latest.verdict)) return { flagged: false, line: `${ref}: latest verdict is ${latest.verdict}; not gated` }
  if (labels.has(NEEDS_OWNER_LABEL)) return { flagged: false, line: `${ref}: ${latest.verdict} verdict has ${NEEDS_OWNER_LABEL}` }
  if (ownerAnsweredAfter(issue.comments, latest.at)) {
    return { flagged: false, line: `${ref}: ${latest.verdict} verdict was answered by the owner after it (${new Date(latest.at).toISOString()})` }
  }
  return {
    flagged: true,
    line:
      `research-verdict-gate: ${ref} has an ${latest.verdict} verdict (${new Date(latest.at).toISOString()}) with no ` +
      `${NEEDS_OWNER_LABEL} and no owner answer after it. Add ${NEEDS_OWNER_LABEL} with the recommended build as the question, then check again before closing the child.`,
  }
}

interface GhIssueJson {
  labels: { name: string }[]
  comments: { body: string; createdAt: string }[]
}

/** Read an issue's labels and comments with `gh`. Never throws: a failure comes back as `ok: false`. */
export function readIssueWithGh(ref: string): IssueReading {
  const match = ISSUE_REF.exec(ref)
  const repo = match?.[1]
  const number = match?.[2]
  if (repo === undefined || number === undefined) return { ok: false, reason: `not an owner/repo#number reference: ${ref}` }
  try {
    const stdout = execFileSync('gh', ['issue', 'view', number, '-R', repo, '--json', 'labels,comments'], {
      encoding: 'utf8',
      timeout: GH_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const parsed = JSON.parse(stdout) as GhIssueJson
    return {
      ok: true,
      issue: {
        labels: parsed.labels.map((label) => label.name),
        comments: parsed.comments.map((comment) => ({ body: comment.body, createdAt: comment.createdAt })),
      },
    }
  } catch (error) {
    const [reason = String(error)] = error instanceof Error ? error.message.split('\n') : [String(error)]
    return { ok: false, reason }
  }
}
