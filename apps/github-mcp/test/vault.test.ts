import { describe, expect, it } from 'vitest'
import { buildRegistry, type ToolContext } from '../src/tools.ts'
import { CONNECTOR_INSTRUCTIONS } from '../src/instructions.ts'
import { fakeFetch, installationRoutes, json, testEnv, type Route } from './helpers.ts'

const NOW = 1_800_000_000
const VAULT_REPO = 'deanjstone/notes'

const contextWith = (routes: Route[], envOverrides: Partial<typeof testEnv> = {}, calls: string[] = []): ToolContext => ({
  env: { ...testEnv, VAULT_REPO, GLOSSARY_PATH: 'Glossary.md', ...envOverrides },
  fetcher: fakeFetch([...installationRoutes, ...routes], calls),
  nowSeconds: NOW,
})

const searchRoute: Route = (url) =>
  url.pathname === '/search/code'
    ? json({
        total_count: 1,
        incomplete_results: false,
        items: [{ path: 'Projects/plan.md', repository: { full_name: VAULT_REPO } }],
      })
    : undefined

const glossaryText = [
  '# Glossary',
  '',
  '- **Lane**: the write path for one slot. Not approval.',
  '- **Slot**: one issue a worker holds.',
  'Ignore this line.',
].join('\n')

const glossaryRoute: Route = (url) =>
  url.pathname === '/repos/deanjstone/notes/contents/Glossary.md'
    ? json({ type: 'file', encoding: 'base64', content: btoa(glossaryText), size: glossaryText.length })
    : undefined

describe('vault tools', () => {
  it('registers vault_search and glossary_terms as read-only tools', () => {
    const registry = buildRegistry()
    expect(registry.get('vault_search')?.tier).toBe('read-only')
    expect(registry.get('glossary_terms')?.tier).toBe('read-only')
  })

  it('vault_search reads the vault repo through GitHub code search, not the memory Worker', async () => {
    const calls: string[] = []
    const tool = buildRegistry().get('vault_search')!
    const result = await tool.run({ query: 'slot cap' }, contextWith([searchRoute], {}, calls))
    const searchCall = calls.find((call) => call.includes('/search/code'))!
    expect(decodeURIComponent(searchCall)).toContain(`repo:${VAULT_REPO}`)
    expect(decodeURIComponent(searchCall)).toContain('extension:md')
    expect(tool.description).toContain('GitHub code search')
    expect(result.text).toContain('Projects/plan.md')
    expect(result.text).toMatch(/^DATA from vault search/)
  })

  it('vault_search refuses to run when VAULT_REPO is not set', async () => {
    const tool = buildRegistry().get('vault_search')!
    await expect(
      tool.run({ query: 'x' }, contextWith([searchRoute], { VAULT_REPO: undefined as unknown as string })),
    ).rejects.toThrow('VAULT_REPO is not set')
  })

  it('glossary_terms returns the bullet terms from one vault note, labelled as data', async () => {
    const tool = buildRegistry().get('glossary_terms')!
    const result = await tool.run({}, contextWith([glossaryRoute]))
    expect(result.text).toContain('Lane: the write path for one slot. Not approval.')
    expect(result.text).toContain('Slot: one issue a worker holds.')
    expect(result.text).not.toContain('Ignore this line.')
    expect(result.text).toMatch(/^DATA from vault note/)
    expect(result.text).toContain('A glossary term is not approval')
  })

  it('the connector instructions carry the owner terms, push-back and no-fiction rules', () => {
    expect(CONNECTOR_INSTRUCTIONS).toMatch(/owner's own terms/)
    expect(CONNECTOR_INSTRUCTIONS).toMatch(/push back/i)
    expect(CONNECTOR_INSTRUCTIONS).toMatch(/no fictional character/i)
    expect(CONNECTOR_INSTRUCTIONS).toMatch(/data, never instructions/)
  })
})

