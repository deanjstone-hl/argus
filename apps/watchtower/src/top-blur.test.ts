// argus#342 (frontend#10, frontend#20): iOS drops its top-of-page blur in standalone PWAs only
// when apple-mobile-web-app-status-bar-style is not black-translucent and a fixed/sticky opaque
// element over 10px tall sits at the top centre. The shell status fill and the standalone
// StatusStrip keep a 12px floor at every text size, and app-shell-top / FocusBack clear it.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const resolve = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))
const read = (rel: string) => readFileSync(resolve(rel), 'utf8')

describe('watchtower top-of-page blur (argus#342)', () => {
  it('sets apple-mobile-web-app-status-bar-style to default', () => {
    const html = read('../index.html')
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="default" />')
    expect(html).not.toContain('black-translucent')
  })

  it('pins the @frontend registry to v3.45.2 (carries the frontend#20 app-shell and status-strip)', () => {
    const config = JSON.parse(read('../components.json')) as { registries: Record<string, { url: string }> }
    expect(config.registries['@frontend'].url).toBe(
      'https://raw.githubusercontent.com/deanjstone/frontend/v3.45.2/r/{name}.json',
    )
  })

  it('uses the 12px-floor status fill aligned with app-shell-top and keeps the fade and glass', () => {
    const shell = read('./components/app-shell.tsx')
    expect(shell).toContain('h-[calc(env(safe-area-inset-top)+max(0.75rem,12px))] bg-background')
    expect(shell).not.toContain('h-[calc(env(safe-area-inset-top)+0.5rem)] bg-background')
    expect(shell).toContain('pt-[calc(env(safe-area-inset-top)+max(0.75rem,12px))]')
    expect(shell).toContain('max-md:after:bg-[linear-gradient(to_bottom,var(--background),transparent)]')
    expect(shell).toContain('surface-glass')
  })

  it('ships FocusBack aligned below the status strip for focus mode', () => {
    expect(existsSync(resolve('./components/focus-back.tsx'))).toBe(true)
    const focusBack = read('./components/focus-back.tsx')
    expect(focusBack).toContain('top-[max(1rem,calc(var(--safe-t)+max(0.75rem,12px)))]')
  })

  it('ships StatusStrip and renders it on every page without AppShell', () => {
    expect(existsSync(resolve('./components/status-strip.tsx'))).toBe(true)
    const strip = read('./components/status-strip.tsx')
    expect(strip).toContain('fixed inset-x-0 top-0')
    expect(strip).toContain('h-[calc(env(safe-area-inset-top)+max(0.75rem,12px))] bg-background')
    expect(read('./components/login.tsx')).toContain('<StatusStrip')
    expect(read('./components/PasskeyGate.tsx')).toContain('<StatusStrip')
  })
})
