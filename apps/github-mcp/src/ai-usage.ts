// Reads the usage figures the watchtower collector already records (the
// claude-window and ai-usage checks) and turns them into owner-facing lines.
// No collector of its own, no model request: the input is the checks rows.

export const AI_USAGE_STALE_MS = 30 * 60 * 1000

export interface WatchtowerCheck {
  service_key: string
  host: string
  status: string
  detail: Record<string, unknown> | null
  checked_at: string
}

interface WindowLimit {
  utilization: number
  resetsAt: string | null
}

interface HostUsage {
  name: string
  status: string
  totalTokens: number
  totalCost: number
  latestPeriod: string | null
  error?: string
}

const sydneyFormatter = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Sydney',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZoneName: 'short',
})

// Owner-facing time: Australia/Sydney, labelled AEDT or AEST.
export const formatSydney = (iso: string): string => {
  const parts = Object.fromEntries(sydneyFormatter.formatToParts(new Date(iso)).map((part) => [part.type, part.value]))
  return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} ${parts.timeZoneName}`
}

const isStale = (checkedAt: string, nowMs: number): boolean => nowMs - Date.parse(checkedAt) > AI_USAGE_STALE_MS

const windowLine = (label: string, limit: WindowLimit | null | undefined, check: WatchtowerCheck | undefined, nowMs: number): string => {
  if (!check) return `${label}: no reading (the collector has not reported claude-window)`
  const read = formatSydney(check.checked_at)
  if (isStale(check.checked_at, nowMs)) return `${label}: stale, last read ${read}; value not shown`
  if (!limit) {
    const reason = typeof check.detail?.error === 'string' ? check.detail.error : 'not reported'
    return `${label}: no reading (${reason}), read ${read}`
  }
  const resets = limit.resetsAt ? `resets ${formatSydney(limit.resetsAt)}` : 'reset time not reported'
  return `${label}: ${limit.utilization}% used, ${resets}, read ${read}`
}

const hostLine = (host: HostUsage, checkedAt: string): string => {
  const read = formatSydney(checkedAt)
  if (host.status === 'unreachable') {
    return `- ${host.name}: unreachable${host.error ? ` (${host.error})` : ''}, read ${read}`
  }
  const period = host.latestPeriod ? `, latest day ${host.latestPeriod}` : ''
  return `- ${host.name}: ${host.totalTokens} tokens, $${host.totalCost.toFixed(2)}${period}, read ${read}`
}

export const summarizeAiUsage = (checks: WatchtowerCheck[], nowMs: number): string[] => {
  const claudeWindow = checks.find((check) => check.service_key === 'claude-window')
  const aiUsage = checks.find((check) => check.service_key === 'ai-usage')
  const fiveHour = claudeWindow?.detail?.fiveHour as WindowLimit | null | undefined
  const sevenDay = claudeWindow?.detail?.sevenDay as WindowLimit | null | undefined

  const lines = [
    windowLine('Claude 5-hour', fiveHour, claudeWindow, nowMs),
    windowLine('Claude 7-day', sevenDay, claudeWindow, nowMs),
  ]

  if (!aiUsage) {
    lines.push('Claude Code tokens by host: no reading (the collector has not reported ai-usage)')
    return lines
  }
  const hosts = (aiUsage.detail?.hosts ?? []) as HostUsage[]
  lines.push('Claude Code tokens by host:')
  if (isStale(aiUsage.checked_at, nowMs)) {
    lines.push(`- stale, last read ${formatSydney(aiUsage.checked_at)}; values not shown`)
    return lines
  }
  for (const host of hosts) lines.push(hostLine(host, aiUsage.checked_at))
  return lines
}
