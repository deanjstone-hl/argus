// design-system/207: the dashboard's state signal must come from the status
// tokens, not the chart palette, and must say the state in words as well as
// colour. Healthy on its tint measured 2.86:1 in light mode.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = (file: string) => readFileSync(`${ROOT}${file}`, 'utf8')

describe('service state draws from the status tokens', () => {
  it('gives every status its badge status variant', () => {
    const source = read('src/components/StatusPill.tsx')
    expect(source).toContain("healthy: { label: 'Healthy', variant: 'success' }")
    expect(source).toContain("degraded: { label: 'Degraded', variant: 'warning' }")
    expect(source).toContain("unreachable: { label: 'Unreachable', variant: 'unreachable' }")
    expect(source).toContain("down: { label: 'Down', variant: 'critical' }")
  })

  it('uses no chart colour anywhere in the dashboard state', () => {
    for (const file of ['src/components/StatusPill.tsx', 'src/components/ServiceCard.tsx']) {
      expect(read(file)).not.toMatch(/chart-\d/)
    }
  })

  it('draws no translucent status tint, so the rendered colour is the token itself', () => {
    const source = read('src/components/StatusPill.tsx')
    expect(source).toContain('bg-transparent')
    expect(source).toContain('border-current')
  })

  it('keeps a word and a dot, so state never rests on colour alone', () => {
    const source = read('src/components/StatusPill.tsx')
    expect(source).toContain('bg-current')
    expect(source).toContain('aria-hidden')
  })
})
