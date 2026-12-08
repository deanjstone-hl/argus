import type { HealthStatus, ServiceCheck } from '@argus/watchtower-contract'

// How the board lists checks: everything that needs attention first, worst
// state first, then the healthy ones. The order is the signal — a phone shows
// only the first card or two, so a down service has to be one of them.
export const STATUS_SEVERITY: Record<HealthStatus, number> = {
  down: 0,
  degraded: 1,
  unreachable: 2,
  healthy: 3,
}

export function needsAttention(status: HealthStatus): boolean {
  return status !== 'healthy'
}

export function sortBySeverity(checks: ServiceCheck[]): ServiceCheck[] {
  return [...checks].sort((a, b) => STATUS_SEVERITY[a.status] - STATUS_SEVERITY[b.status])
}

export interface StatusBoard {
  attention: ServiceCheck[]
  healthy: ServiceCheck[]
}

export function splitByAttention(checks: ServiceCheck[]): StatusBoard {
  const attention: ServiceCheck[] = []
  const healthy: ServiceCheck[] = []
  for (const check of checks) {
    if (needsAttention(check.status)) attention.push(check)
    else healthy.push(check)
  }
  return { attention: sortBySeverity(attention), healthy }
}

export function groupByHost(checks: ServiceCheck[]): [string, ServiceCheck[]][] {
  const byHost = new Map<string, ServiceCheck[]>()
  for (const check of checks) {
    const group = byHost.get(check.host) ?? []
    group.push(check)
    byHost.set(check.host, group)
  }
  return [...byHost.entries()]
}

// "2 need attention · 9 healthy", the one-line summary above the board.
export function countLine(attention: number, healthy: number): string {
  const attentionLabel = attention === 1 ? '1 needs attention' : `${attention} need attention`
  const healthyLabel = healthy === 1 ? '1 healthy' : `${healthy} healthy`
  return `${attentionLabel} · ${healthyLabel}`
}
