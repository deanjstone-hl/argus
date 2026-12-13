import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { readTicket, writeTicket } from './store.js'

const execFileAsync = promisify(execFile)

export interface IssueInput {
  repo: string
  title: string
  body: string
}

/** Creates a GitHub issue and returns its URL. Injected so tests never touch GitHub. */
export type IssueCreator = (input: IssueInput) => Promise<string>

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
