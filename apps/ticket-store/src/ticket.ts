import { parse } from 'yaml'

/**
 * The record limit for one ticket file. The owner raised it so a ticket with its full
 * comment thread fits, with headroom (argus#279, 15 Dec 2026, 11:04 AEDT).
 */
export const MAX_RECORD_BYTES = 256 * 1024

export const TICKET_TYPES = ['bug', 'security', 'efficiency', 'feat', 'dev'] as const
export type TicketType = (typeof TICKET_TYPES)[number]

export const TICKET_STATES = ['open', 'filed', 'closed'] as const
export type TicketState = (typeof TICKET_STATES)[number]

/** A measured saving: required on an efficiency ticket before its points count. */
export interface Saves {
  resource: string
  today: number
  expected: number
  source: string
}

/** Owner's words for a budget exemption, kept on the ticket with its date. */
export interface BudgetExempt {
  by: string
  quote: string
  at: string
  until?: string
}

export interface Ticket {
  id: string
  title: string
  repo: string
  type: TicketType
  state: TicketState
  /** ISO date (YYYY-MM-DD) the ticket was written. Drives the age factor. */
  created: string
  pinned: boolean
  held: boolean
  unblocks: string[]
  blocked_by: string[]
  portfolio?: boolean
  part_of_started_map?: boolean
  saves?: Saves
  budget_exempt?: BudgetExempt
  parent?: string
  /** The GitHub issue URL, written back once the ticket is filed. */
  issue?: string
  /** True while the ticket waits on the owner. Absent means not waiting, and is not written. */
  needs_owner?: boolean
}

export interface TicketFile {
  ticket: Ticket
  body: string
  /** Front matter keys this code does not know. Kept verbatim on rewrite. */
  extra: Record<string, unknown>
}

export class TicketError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TicketError'
  }
}

const KNOWN_KEYS = [
  'id',
  'title',
  'repo',
  'type',
  'state',
  'created',
  'pinned',
  'held',
  'unblocks',
  'blocked_by',
  'portfolio',
  'part_of_started_map',
  'saves',
  'budget_exempt',
  'parent',
  'issue',
  'needs_owner',
] as const

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

const requireString = (raw: Record<string, unknown>, key: string): string => {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TicketError(`ticket front matter needs a non-empty "${key}"`)
  }
  return value
}

const optionalBoolean = (raw: Record<string, unknown>, key: string): boolean | undefined => {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new TicketError(`"${key}" must be true or false`)
  return value
}

const stringList = (raw: Record<string, unknown>, key: string): string[] => {
  const value = raw[key]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new TicketError(`"${key}" must be a list of ticket ids`)
  }
  return value as string[]
}

const toTicket = (raw: Record<string, unknown>): Ticket => {
  const type = requireString(raw, 'type')
  if (!(TICKET_TYPES as readonly string[]).includes(type)) {
    throw new TicketError(`unknown ticket type "${type}"`)
  }
  const state = raw['state'] === undefined ? 'open' : requireString(raw, 'state')
  if (!(TICKET_STATES as readonly string[]).includes(state)) {
    throw new TicketError(`unknown ticket state "${state}"`)
  }
  const ticket: Ticket = {
    id: requireString(raw, 'id'),
    title: requireString(raw, 'title'),
    repo: requireString(raw, 'repo'),
    type: type as TicketType,
    state: state as TicketState,
    created: requireString(raw, 'created'),
    pinned: optionalBoolean(raw, 'pinned') ?? false,
    held: optionalBoolean(raw, 'held') ?? false,
    unblocks: stringList(raw, 'unblocks'),
    blocked_by: stringList(raw, 'blocked_by'),
  }
  const portfolio = optionalBoolean(raw, 'portfolio')
  if (portfolio !== undefined) ticket.portfolio = portfolio
  const partOfStartedMap = optionalBoolean(raw, 'part_of_started_map')
  if (partOfStartedMap !== undefined) ticket.part_of_started_map = partOfStartedMap
  if (raw['saves'] !== undefined) ticket.saves = raw['saves'] as Saves
  if (raw['budget_exempt'] !== undefined) ticket.budget_exempt = raw['budget_exempt'] as BudgetExempt
  if (typeof raw['parent'] === 'string') ticket.parent = raw['parent']
  if (typeof raw['issue'] === 'string') ticket.issue = raw['issue']
  const needsOwner = optionalBoolean(raw, 'needs_owner')
  if (needsOwner !== undefined) ticket.needs_owner = needsOwner
  return ticket
}

/** Reads the command-line value for the owner-wait mark: only `true` or `false`. */
export const parseNeedsOwnerValue = (text: string): boolean => {
  if (text === 'true') return true
  if (text === 'false') return false
  throw new TicketError(`needs-owner takes true or false, got "${text}"`)
}

export const parseTicket = (text: string): TicketFile => {
  const match = FRONT_MATTER.exec(text)
  if (!match) throw new TicketError('ticket file has no YAML front matter')
  const parsed: unknown = parse(match[1] ?? '')
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TicketError('ticket front matter must be a mapping')
  }
  const raw = parsed as Record<string, unknown>
  const extra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!(KNOWN_KEYS as readonly string[]).includes(key)) extra[key] = value
  }
  return { ticket: toTicket(raw), body: match[2] ?? '', extra }
}

const ticketFields = (ticket: Ticket): Record<string, unknown> => {
  const fields: Record<string, unknown> = {
    id: ticket.id,
    title: ticket.title,
    repo: ticket.repo,
    type: ticket.type,
    state: ticket.state,
    created: ticket.created,
    pinned: ticket.pinned,
    held: ticket.held,
    unblocks: ticket.unblocks,
    blocked_by: ticket.blocked_by,
  }
  if (ticket.portfolio !== undefined) fields['portfolio'] = ticket.portfolio
  if (ticket.part_of_started_map !== undefined) fields['part_of_started_map'] = ticket.part_of_started_map
  if (ticket.saves !== undefined) fields['saves'] = ticket.saves
  if (ticket.budget_exempt !== undefined) fields['budget_exempt'] = ticket.budget_exempt
  if (ticket.parent !== undefined) fields['parent'] = ticket.parent
  if (ticket.issue !== undefined) fields['issue'] = ticket.issue
  if (ticket.needs_owner === true) fields['needs_owner'] = true
  return fields
}

const YAML_RESERVED = /^(true|false|yes|no|on|off|null|~|[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?)$/i
const YAML_NEEDS_QUOTE = /^[\s-?:,[\]{}#&*!|>'"%@`]|[\r\n\t]|:\s|\s#|:$|[\s,[\]{}]$/

const formatScalar = (value: unknown): string => {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  const text = String(value)
  if (text === '' || YAML_RESERVED.test(text) || YAML_NEEDS_QUOTE.test(text) || /[\r\n]/.test(text)) {
    return JSON.stringify(text)
  }
  return text
}

const isPrimitive = (value: unknown): boolean =>
  value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'

const formatEntry = (key: string, value: unknown, indent = ''): string[] => {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}${key}: []`]
    if (value.every(isPrimitive)) {
      return [`${indent}${key}: [${value.map(formatScalar).join(', ')}]`]
    }
    return [
      `${indent}${key}:`,
      ...value.flatMap((item) => {
        if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
          const entries = Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined)
          if (entries.length === 0) return [`${indent}  - {}`]
          const [first, ...rest] = entries
          return [
            `${indent}  - ${first![0]}: ${formatScalar(first![1])}`,
            ...rest.flatMap(([k, v]) => formatEntry(k, v, `${indent}    `)),
          ]
        }
        return [`${indent}  - ${formatScalar(item)}`]
      }),
    ]
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    if (entries.length === 0) return [`${indent}${key}: {}`]
    return [`${indent}${key}:`, ...entries.flatMap(([k, v]) => formatEntry(k, v, `${indent}  `))]
  }
  return [`${indent}${key}: ${formatScalar(value)}`]
}

const formatFrontMatter = (fields: Record<string, unknown>): string => {
  const lines: string[] = []
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue
    lines.push(...formatEntry(key, value))
  }
  return `${lines.join('\n')}\n`
}

export const serializeTicket = (file: TicketFile): string => {
  const frontMatter = formatFrontMatter({ ...ticketFields(file.ticket), ...file.extra })
  const text = `---\n${frontMatter}---\n${file.body.replace(/^\n+/, '\n')}`
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_RECORD_BYTES) {
    throw new TicketError(`ticket ${file.ticket.id} is ${bytes} bytes; the record limit is ${MAX_RECORD_BYTES / 1024} KB`)
  }
  return text
}
