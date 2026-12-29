import { describe, expect, it } from 'vitest'

import { AFK_THREAD, text, world } from './helpers.js'
import type { IssueReading } from '../src/research-verdict-gate.js'

const RESEARCH_CHILD = 'child-research-1'
const CHILD_ISSUE = 'deanjstone-hl/argus#900'

/** A fake issue reader: answers from a map keyed by the issue ref, and records what it was asked. */
function fakeReader(issues: Record<string, IssueReading>) {
  const asked: string[] = []
  const readIssue = (ref: string): IssueReading => {
    asked.push(ref)
    const reading = issues[ref]
    if (!reading) return { ok: false, reason: `gh exited 1: could not resolve ${ref}` }
    return reading
  }
  return { readIssue, asked }
}

const researchIssue = (overrides: Partial<{ labels: string[]; comments: { body: string; createdAt: string }[] }> = {}): IssueReading => ({
  ok: true,
  issue: {
    labels: ['wayfinder:research'],
    comments: [{ body: 'Findings.\n\nVerdict: adopt', createdAt: '2026-12-01T00:00:00Z' }],
    ...overrides,
  },
})

async function startResearchChild(aquila: { ok: (name: string, args?: Record<string, unknown>) => Promise<any> }, issue = CHILD_ISSUE) {
  await aquila.ok('child_start', { thread_id: RESEARCH_CHILD, purpose: 'research the window signal', issue })
}

describe('child_close and the research verdict gate', () => {
  it('refuses to close a research child whose latest verdict is adopt and nothing has put it in the owner queue', async () => {
    const { readIssue } = fakeReader({ [CHILD_ISSUE]: researchIssue() })
    const { as } = world({ readIssue })
    const aquila = await as('direction')
    await startResearchChild(aquila)

    const refused = await aquila.call('child_close', { thread_id: RESEARCH_CHILD, outcome: 'done', note: 'verdict in' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain(`research-verdict-gate: ${CHILD_ISSUE} has an adopt verdict`)
    expect(text(refused)).toContain('needs:owner')
    expect((await aquila.ok('ledger_read')).children).toEqual([expect.objectContaining({ thread_id: RESEARCH_CHILD, closed_at: null })])
  })

  it('closes the child once the verdict issue carries needs:owner', async () => {
    const { readIssue } = fakeReader({ [CHILD_ISSUE]: researchIssue({ labels: ['wayfinder:research', 'needs:owner'] }) })
    const { as } = world({ readIssue })
    const aquila = await as('direction')
    await startResearchChild(aquila)

    const closed = await aquila.ok('child_close', { thread_id: RESEARCH_CHILD, outcome: 'done' })
    expect(closed.child).toMatchObject({ thread_id: RESEARCH_CHILD, outcome: 'done' })
  })

  it('closes a research child whose latest verdict is pass', async () => {
    const { readIssue } = fakeReader({
      [CHILD_ISSUE]: researchIssue({ comments: [{ body: 'Verdict: adapt', createdAt: '2026-12-01T00:00:00Z' }, { body: 'Verdict: pass', createdAt: '2026-12-02T00:00:00Z' }] }),
    })
    const { as } = world({ readIssue })
    const aquila = await as('direction')
    await startResearchChild(aquila)

    expect((await aquila.ok('child_close', { thread_id: RESEARCH_CHILD, outcome: 'abandoned' })).child.outcome).toBe('abandoned')
  })

  it('closes a child whose issue has no verdict comment', async () => {
    const { readIssue } = fakeReader({ [CHILD_ISSUE]: researchIssue({ comments: [] }) })
    const { as } = world({ readIssue })
    const aquila = await as('direction')
    await startResearchChild(aquila)

    expect((await aquila.ok('child_close', { thread_id: RESEARCH_CHILD, outcome: 'done' })).child.outcome).toBe('done')
  })

  it('closes a child whose issue is not a research issue, even with an adopt verdict', async () => {
    const { readIssue } = fakeReader({ [CHILD_ISSUE]: researchIssue({ labels: ['type:feat'] }) })
    const { as } = world({ readIssue })
    const aquila = await as('direction')
    await startResearchChild(aquila)

    expect((await aquila.ok('child_close', { thread_id: RESEARCH_CHILD, outcome: 'done' })).child.outcome).toBe('done')
  })

  it('refuses with a retry message when the child issue cannot be read, and leaves the child open', async () => {
    const { readIssue } = fakeReader({})
    const { as } = world({ readIssue })
    const aquila = await as('direction')
    await startResearchChild(aquila)

    const refused = await aquila.call('child_close', { thread_id: RESEARCH_CHILD, outcome: 'done' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain(`cannot read ${CHILD_ISSUE}`)
    expect(text(refused)).toContain('retry child_close')
    expect((await aquila.ok('ledger_read')).children).toEqual([expect.objectContaining({ thread_id: RESEARCH_CHILD, closed_at: null })])
  })

  it('reads the issue the child was started on, from the ledger', async () => {
    const { readIssue, asked } = fakeReader({ [CHILD_ISSUE]: researchIssue({ labels: ['type:feat'] }) })
    const { as } = world({ readIssue })
    const aquila = await as('direction')
    await startResearchChild(aquila)
    await aquila.ok('child_close', { thread_id: RESEARCH_CHILD, outcome: 'done' })

    expect(asked).toEqual([CHILD_ISSUE])
  })

  it('does not read an issue for a child started without one', async () => {
    const { readIssue, asked } = fakeReader({})
    const { as } = world({ readIssue })
    const aquila = await as('direction')
    await aquila.ok('child_start', { thread_id: 'child-noissue', purpose: 'research the window signal' })

    expect((await aquila.ok('child_close', { thread_id: 'child-noissue', outcome: 'done' })).child.outcome).toBe('done')
    expect(asked).toEqual([])
  })
})
