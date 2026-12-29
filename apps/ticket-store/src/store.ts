import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { parseTicket, serializeTicket, TicketError, type TicketFile } from './ticket.js'

const SAFE_ID = /^[a-z0-9][a-z0-9-]*$/

const assertSafeId = (id: string): void => {
  if (!SAFE_ID.test(id)) throw new TicketError(`ticket id "${id}" must be lowercase letters, digits and hyphens`)
}

/** Slug from the title plus six random characters, so two hosts filing offline cannot collide. */
export const newTicketId = (title: string): string => {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  const suffix = randomBytes(3).toString('hex')
  return slug === '' ? `ticket-${suffix}` : `${slug}-${suffix}`
}

export const ticketPath = (ticketDir: string, id: string): string => {
  assertSafeId(id)
  return join(ticketDir, `${id}.md`)
}

/** Writes the file through a temp name and a rename, so a crash never leaves half a ticket. */
export const writeTicket = async (ticketDir: string, file: TicketFile): Promise<void> => {
  const text = serializeTicket(file)
  const target = ticketPath(ticketDir, file.ticket.id)
  await mkdir(ticketDir, { recursive: true })
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, text, 'utf8')
  await rename(temp, target)
}

export const readTicket = async (ticketDir: string, id: string): Promise<TicketFile> => {
  const text = await readFile(ticketPath(ticketDir, id), 'utf8')
  return parseTicket(text)
}

/** Sets or clears the owner-wait mark in the ticket's own file, keeping the rest of it. */
export const setTicketNeedsOwner = async (ticketDir: string, id: string, needsOwner: boolean): Promise<void> => {
  const file = await readTicket(ticketDir, id)
  await writeTicket(ticketDir, { ...file, ticket: { ...file.ticket, needs_owner: needsOwner } })
}

/** Every ticket file in the folder. Any file that does not parse fails the whole read. */
export const listTickets = async (ticketDir: string): Promise<TicketFile[]> => {
  let names: string[]
  try {
    names = await readdir(ticketDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const files: TicketFile[] = []
  for (const name of names.filter((entry) => entry.endsWith('.md')).sort()) {
    const text = await readFile(join(ticketDir, name), 'utf8')
    try {
      files.push(parseTicket(text))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new TicketError(`${name}: ${reason}`)
    }
  }
  return files
}
