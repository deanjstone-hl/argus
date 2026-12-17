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
  it('accepts an empty shape with paused false', () => expect(problems({ maps: [], labels: [], paused: false })).toEqual([]))

  it('refuses a value that is not a mapping', () => expect(problems(['o/r#1'])).toEqual(['priority must be a mapping of maps, labels and paused']))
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
    expect(problems({ paused: true })).toEqual(['priority.paused needs at least one map or label, or it would leave nothing to pick'])
  })
  it('refuses paused with empty maps and labels', () => {
    expect(problems({ maps: [], labels: [], paused: true })).toEqual(['priority.paused needs at least one map or label, or it would leave nothing to pick'])
  })
})
