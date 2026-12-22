import { describe, expect, it } from 'vitest'

import { directivesProblems } from '../src/directives.js'

// config#2461 (argus#298): the owner's `priority` key is a record key the directives store accepts, shaped
// {maps: owner/repo#N[], labels: string[], paused: boolean}. `paused` needs a map or a label to pick from.

const MINIMAL = { cadence_minutes: 30, max_slots: 2, repo_holds: [], take_next: [], ordering: [] }

const problems = (priority: unknown) => directivesProblems({ ...MINIMAL, priority })

describe('priority is a record key: {maps, labels, paused}', () => {
  it('accepts absence', () => expect(directivesProblems({ ...MINIMAL })).toEqual([]))
  it('accepts maps only', () => expect(problems({ maps: ['deanjstone-hl/argus#298'] })).toEqual([]))
  it('accepts labels only', () => expect(problems({ labels: ['wave:w1'] })).toEqual([]))
  it('accepts paused with a map', () => expect(problems({ maps: ['o/r#1'], paused: true })).toEqual([]))
  it('accepts paused with a label', () => expect(problems({ labels: ['wave:w1'], paused: true })).toEqual([]))
  it('accepts issues as owner/repo#N strings', () => expect(problems({ issues: ['o/r#1'], paused: true })).toEqual([]))
  it('accepts issues as {issue, until} with an offset', () => {
    expect(problems({ issues: [{ issue: 'o/r#1', until: '2026-12-24T09:00:00+11:00' }], paused: true })).toEqual([])
  })
  it.each([['o/r'], ['o#1']])('refuses a bad issue string %s', (ref) => {
    expect(problems({ issues: [ref] })).toEqual(['priority.issues[0] must be owner/repo#N'])
  })
  it('refuses an issue entry that is neither a string nor a mapping', () => {
    expect(problems({ issues: [7] })).toEqual(['priority.issues[0] must be owner/repo#N or {issue, until}'])
  })
  it('refuses an unknown field on an issue entry', () => {
    expect(problems({ issues: [{ issue: 'o/r#1', why: 'x' }] })).toEqual(['priority.issues[0] has unknown field: why'])
  })
  it('refuses an issue entry without a valid issue', () => {
    expect(problems({ issues: [{ until: '2026-12-24T09:00:00+11:00' }] })).toEqual(['priority.issues[0].issue must be owner/repo#N'])
  })
  it('refuses an until with no offset', () => {
    expect(problems({ issues: [{ issue: 'o/r#1', until: '2026-12-24T09:00:00' }] })).toEqual(['priority.issues[0].until must be an ISO date-time with an offset'])
  })
  it('refuses issues that are not a list', () => {
    expect(problems({ issues: 'o/r#1' })).toEqual(['priority.issues must be a list of owner/repo#N or {issue, until}'])
  })
  it('refuses paused with only an empty issues list', () => {
    expect(problems({ issues: [], paused: true })).toEqual(['priority.paused needs at least one map, label or exempt issue, or it would leave nothing to pick'])
  })
  it('accepts an empty shape with paused false', () => expect(problems({ maps: [], labels: [], paused: false })).toEqual([]))

  it('refuses a value that is not a mapping', () => expect(problems(['o/r#1'])).toEqual(['priority must be a mapping of maps, labels, issues and paused']))
  it('refuses an unknown field', () => expect(problems({ maps: ['o/r#1'], why: 'x' })).toEqual(['priority has unknown field: why']))
  it.each([['o/r'], ['o/r#0'], ['o#1'], [7]])('refuses a bad map ref %s', (ref) => {
    expect(problems({ maps: [ref] })).toEqual(['priority.maps must be a list of owner/repo#N'])
  })
  it('refuses maps that are not a list', () => expect(problems({ maps: 'o/r#1' })).toEqual(['priority.maps must be a list of owner/repo#N']))
  it.each([[''], [3]])('refuses a bad label %s', (label) => {
    expect(problems({ labels: [label] })).toEqual(['priority.labels must be a list of label names'])
  })
  it('refuses labels that are not a list', () => expect(problems({ labels: 'wave:w1' })).toEqual(['priority.labels must be a list of label names']))
  it.each(['true', 1, null])('refuses paused %s that is not a boolean', (paused) => {
    expect(problems({ maps: ['o/r#1'], paused })).toEqual(['priority.paused must be true or false'])
  })
  it('refuses paused with neither a map nor a label', () => {
    expect(problems({ paused: true })).toEqual(['priority.paused needs at least one map, label or exempt issue, or it would leave nothing to pick'])
  })
  it('refuses paused with empty maps and labels', () => {
    expect(problems({ maps: [], labels: [], paused: true })).toEqual(['priority.paused needs at least one map, label or exempt issue, or it would leave nothing to pick'])
  })
})
