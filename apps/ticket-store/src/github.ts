import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { parseIssueUrl, type ParsedIssueRef } from './issue-ref.js'
import { listTickets, readTicket, writeTicket } from './store.js'
import type { TicketFile, TicketState } from './ticket.js'

const execFileAsync = promisify(execFile)
const GRAPHQL_BATCH_SIZE = 50

export interface IssueInput {
  repo: string
  title: string
  body: string
}

/** Creates a GitHub issue and returns its URL. Injected so tests never touch GitHub. */
export type IssueCreator = (input: IssueInput) => Promise<string>

export type GithubIssueState = 'open' | 'closed'

export interface IssueLookupResult {
  state: GithubIssueState
  /** Canonical GitHub URL (captures transfers/redirects if any). */
  url?: string
}

/** Fetches live GitHub state for one or more parsed issue refs, keyed by `ref.key`. */
export type IssueStateFetcher = (
  refs: ParsedIssueRef[],
) => Promise<Map<string, IssueLookupResult | Error>>

/** Runs a GraphQL query against GitHub and returns the raw JSON stdout. Injected in tests. */
export type GraphqlRunner = (query: string) => Promise<string>

export interface RefreshChange {
  id: string
  issue: string
  from: TicketState
  to: TicketState
}

export interface RefreshError {
  id: string
  issue: string
  error: string
}

export interface RefreshResult {
  checked: number
  skipped: number
  updated: RefreshChange[]
  errors: RefreshError[]
}

/**
 * Files one ticket. A ticket that already has an issue URL is not filed again.
 * The URL is written back into the file only after GitHub returns it; if the
 * create fails the file stays as it was.
 */
export const fileTicket = async (options: {
  ticketDir: string
  id: string
  create: IssueCreator
}): Promise<string> => {
  const file = await readTicket(options.ticketDir, options.id)
  if (file.ticket.issue !== undefined) return file.ticket.issue

  const url = await options.create({
    repo: file.ticket.repo,
    title: file.ticket.title,
    body: file.body,
  })
  await writeTicket(options.ticketDir, {
    ...file,
    ticket: { ...file.ticket, issue: url, state: 'filed' },
  })
  return url
}

/**
 * The real creator: `gh issue create` with the body in a temp file (never on the
 * command line). Parses the issue URL from gh's stdout.
 */
export const ghIssueCreator: IssueCreator = async ({ repo, title, body }) => {
  const scratch = await mkdtemp(join(tmpdir(), 'ticket-body-'))
  try {
    const bodyFile = join(scratch, 'body.md')
    await writeFile(bodyFile, body, 'utf8')
    const { stdout } = await execFileAsync('gh', [
      'issue',
      'create',
      '-R',
      repo,
      '--title',
      title,
      '--body-file',
      bodyFile,
    ])
    const url = stdout.trim().split('\n').pop() ?? ''
    if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(url)) {
      throw new Error(`gh issue create did not print an issue URL: ${stdout.trim()}`)
    }
    return url
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

const ghGraphqlRunner: GraphqlRunner = async (query) => {
  try {
    const { stdout } = await execFileAsync('gh', ['api', 'graphql', '-f', `query=${query}`])
    return stdout
  } catch (error) {
    // gh exits non-zero when GraphQL returns partial `errors` alongside `data`;
    // if stdout is a GraphQL payload with `data`, let the parser handle per-alias errors.
    const stdout = (error as { stdout?: unknown }).stdout
    if (typeof stdout === 'string' && stdout.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(stdout) as Record<string, unknown>
        if ('data' in parsed) return stdout
      } catch {
        // fall through and rethrow original error
      }
    }
    throw error
  }
}

interface GraphqlPayload {
  data?: Record<string, { issue?: { state?: string; url?: string } | null } | null>
  errors?: Array<{ path?: Array<string | number>; message?: string }>
}

/**
 * Builds a batched GraphQL issue-state fetcher. Every owner/repo/number comes from
 * `parseIssueUrl` / `parseIssueRef` (strict identifier regex), so query interpolation is safe.
 */
export const createGhIssueStateFetcher = (
  runGraphql: GraphqlRunner = ghGraphqlRunner,
  batchSize = GRAPHQL_BATCH_SIZE,
): IssueStateFetcher => {
  return async (refs) => {
    const results = new Map<string, IssueLookupResult | Error>()
    for (let offset = 0; offset < refs.length; offset += batchSize) {
      const batch = refs.slice(offset, offset + batchSize)
      const fields = batch.map(
        (ref, index) =>
          `i${index}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { issue(number: ${ref.number}) { state url } }`,
      )
      const query = `query {\n${fields.join('\n')}\n}`
      const raw = await runGraphql(query)
      const payload = JSON.parse(raw) as GraphqlPayload
      const errorByAlias = new Map<string, string>()
      for (const err of payload.errors ?? []) {
        const alias = typeof err.path?.[0] === 'string' ? err.path[0] : undefined
        if (alias && err.message && !errorByAlias.has(alias)) {
          errorByAlias.set(alias, err.message)
        }
      }
      batch.forEach((ref, index) => {
        const alias = `i${index}`
        const issue = payload.data?.[alias]?.issue
        const state = issue?.state?.toLowerCase()
        if (state === 'open' || state === 'closed') {
          results.set(ref.key, {
            state,
            ...(typeof issue?.url === 'string' && issue.url !== '' ? { url: issue.url } : {}),
          })
        } else {
          results.set(ref.key, new Error(errorByAlias.get(alias) ?? 'issue not found on GitHub'))
        }
      })
    }
    return results
  }
}

export const ghIssueStateFetcher: IssueStateFetcher = createGhIssueStateFetcher()

const refreshedState = (current: TicketState, githubState: GithubIssueState): TicketState => {
  if (githubState === 'closed') return 'closed'
  return current === 'closed' ? 'open' : current
}

/**
 * Refreshes ticket files against live GitHub issue states:
 * - reopened on GitHub (`closed` -> `open`)
 * - closed on GitHub (`open`/`filed` -> `closed`)
 * - unchanged (`open`/`filed` + open, `closed` + closed) are not rewritten
 * - store-only tickets (no `issue:` URL) are skipped untouched
 */
export const refreshTickets = async (options: {
  ticketDir: string
  fetchStates: IssueStateFetcher
  dryRun?: boolean
}): Promise<RefreshResult> => {
  const files = await listTickets(options.ticketDir)
  let checked = 0
  let skipped = 0
  const updated: RefreshChange[] = []
  const errors: RefreshError[] = []

  const linked: Array<{ file: TicketFile; parsed: ParsedIssueRef }> = []
  const uniqueRefs = new Map<string, ParsedIssueRef>()

  for (const file of files) {
    const issueUrl = file.ticket.issue
    if (issueUrl === undefined) {
      skipped += 1
      continue
    }
    const parsed = parseIssueUrl(issueUrl)
    if (!parsed) {
      errors.push({ id: file.ticket.id, issue: issueUrl, error: 'not a valid GitHub issue URL' })
      continue
    }
    linked.push({ file, parsed })
    if (!uniqueRefs.has(parsed.key)) uniqueRefs.set(parsed.key, parsed)
  }

  if (linked.length === 0) return { checked, skipped, updated, errors }

  const states = await options.fetchStates([...uniqueRefs.values()])

  for (const { file, parsed } of linked) {
    const outcome = states.get(parsed.key)
    if (outcome === undefined) {
      errors.push({ id: file.ticket.id, issue: file.ticket.issue!, error: 'no state returned from GitHub' })
      continue
    }
    if (outcome instanceof Error) {
      errors.push({ id: file.ticket.id, issue: file.ticket.issue!, error: outcome.message })
      continue
    }
    checked += 1
    const nextState = refreshedState(file.ticket.state, outcome.state)
    const redirected = outcome.url !== undefined ? parseIssueUrl(outcome.url) : null
    const nextIssue = redirected && redirected.key !== parsed.key ? redirected.url : file.ticket.issue!

    if (nextState !== file.ticket.state || nextIssue !== file.ticket.issue) {
      updated.push({
        id: file.ticket.id,
        issue: nextIssue,
        from: file.ticket.state,
        to: nextState,
      })
      if (!options.dryRun) {
        await writeTicket(options.ticketDir, {
          ...file,
          ticket: { ...file.ticket, state: nextState, issue: nextIssue },
        })
      }
    }
  }

  return { checked, skipped, updated, errors }
}
