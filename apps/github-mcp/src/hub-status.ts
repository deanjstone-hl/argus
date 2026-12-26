// Turns the ops hub's read-only widget payload (GET /api/widget/status) into
// owner-facing lines. The hub returns display-ready strings; this file only
// labels them, dates them and refuses to show figures that are stale.

import { formatSydney } from './ai-usage.ts'

export const HUB_STATUS_STALE_MS = 30 * 60 * 1000

export interface HubWidgetStatus {
  at: string
  slots?: string
  needs?: string
  needs_label?: string
  flags_open?: number | string
  flags_label?: string
  week?: string
  pace?: string
  rung?: string
  errors?: string
  critical?: boolean
  relevance?: string
}

const isHubWidgetStatus = (value: unknown): value is HubWidgetStatus =>
  typeof value === 'object' && value !== null && typeof (value as { at?: unknown }).at === 'string'

const figure = (value: unknown): string => (value === undefined || value === null || value === '' ? 'not reported' : String(value))

export const summarizeHubStatus = (payload: unknown, nowMs: number): string[] => {
  if (!isHubWidgetStatus(payload)) return ['Hub status: no reading (the hub answered without a figure time)']
  const readAt = Date.parse(payload.at)
  if (Number.isNaN(readAt)) return ['Hub status: no reading (the hub gave an unreadable figure time)']
  const read = formatSydney(payload.at)
  if (nowMs - readAt > HUB_STATUS_STALE_MS) {
    return [`Hub status: stale, last read ${read}; figures not shown`]
  }
  return [
    `Read ${read}`,
    `Open promotion cards: ${figure(payload.flags_label ?? payload.flags_open)}`,
    `Slots in use: ${figure(payload.slots)}`,
    `Needs you: ${figure(payload.needs_label ?? payload.needs)}`,
    `Errors: ${figure(payload.errors)}`,
    `Relevance: ${figure(payload.relevance)}${payload.critical ? ' (critical)' : ''}`,
    `Week: ${figure(payload.week)}, pace: ${figure(payload.pace)}, budget rung: ${figure(payload.rung)}`,
  ]
}
