// design-system/207: the board puts what needs attention first and says how
// many services sit in each group.
import type { HealthStatus, ServiceCheck } from '@argus/watchtower-contract'
import { describe, expect, it } from 'vitest'

import { countLine, groupByHost, needsAttention, sortBySeverity, splitByAttention } from './status-board'

const check = (service_key: string, status: HealthStatus, host = 'homelab'): ServiceCheck => ({
  service_key,
  host,
  status,
  detail: null,
  checked_at: '2026-12-09T00:00:00.000Z',
})

describe('status board', () => {
  it('counts every state but healthy as needing attention', () => {
    expect(needsAttention('healthy')).toBe(false)
    expect(needsAttention('degraded')).toBe(true)
    expect(needsAttention('unreachable')).toBe(true)
    expect(needsAttention('down')).toBe(true)
  })

  it('sorts worst state first without touching the input', () => {
    const input = [check('a', 'healthy'), check('b', 'unreachable'), check('c', 'down'), check('d', 'degraded')]
    expect(sortBySeverity(input).map((entry) => entry.service_key)).toEqual(['c', 'd', 'b', 'a'])
    expect(input.map((entry) => entry.service_key)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('splits the board into attention first, then healthy', () => {
    const { attention, healthy } = splitByAttention([
      check('ok-1', 'healthy'),
      check('degraded', 'degraded'),
      check('ok-2', 'healthy'),
      check('down', 'down'),
    ])
    expect(attention.map((entry) => entry.service_key)).toEqual(['down', 'degraded'])
    expect(healthy.map((entry) => entry.service_key)).toEqual(['ok-1', 'ok-2'])
  })

  it('writes the count line the owner reads', () => {
    expect(countLine(2, 9)).toBe('2 need attention · 9 healthy')
    expect(countLine(1, 1)).toBe('1 needs attention · 1 healthy')
    expect(countLine(0, 3)).toBe('0 need attention · 3 healthy')
  })

  it('groups by host, keeping the checks in each host in order', () => {
    expect(
      groupByHost([check('a', 'down', 'homelab'), check('b', 'degraded', 'lgn5'), check('c', 'healthy', 'homelab')]),
    ).toEqual([
      ['homelab', [check('a', 'down', 'homelab'), check('c', 'healthy', 'homelab')]],
      ['lgn5', [check('b', 'degraded', 'lgn5')]],
    ])
  })
})
