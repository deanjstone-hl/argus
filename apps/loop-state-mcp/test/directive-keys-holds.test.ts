import { describe, expect, it } from 'vitest'

import { directiveKeyPlaces, directivesProblems } from '../src/directives.js'

const MINIMAL = { cadence_minutes: 30, max_slots: 2, repo_holds: [], take_next: [], ordering: [] }
const UNTIL = '2026-11-06T00:00:00+11:00'

const withHolds = (holds: unknown) => ({ ...MINIMAL, holds })

describe('holds is a record key: a list of {issue, reason, until?} or {labels, except?, reason, until?}', () => {
  it('registers holds, start_sequence and critical_path as record keys', () => {
    const places = directiveKeyPlaces()
    expect(places.holds).toEqual(['record'])
    expect(places.start_sequence).toEqual(['record'])
    expect(places.critical_path).toEqual(['record'])
  })

  it('accepts absence and an empty list', () => {
    expect(directivesProblems({ ...MINIMAL })).toEqual([])
    expect(directivesProblems(withHolds([]))).toEqual([])
  })

  it('accepts the issue form, with and without until', () => {
    expect(directivesProblems(withHolds([{ issue: 'deanjstone-hl/argus#445', reason: 'owner hold' }]))).toEqual([])
    expect(directivesProblems(withHolds([{ issue: 'deanjstone-hl/argus#445', reason: 'owner hold', until: UNTIL }]))).toEqual([])
  })

  it('accepts the labels form, with and without except and until', () => {
    expect(directivesProblems(withHolds([{ labels: ['wave:w2'], reason: 'parked' }]))).toEqual([])
    expect(
      directivesProblems(
        withHolds([{ labels: ['wave:w2', 'mode:afk'], except: { issues: ['o/r#1'], maps: ['o/r#2'], labels: ['steer:next'] }, reason: 'x', until: UNTIL }]),
      ),
    ).toEqual([])
  })

  it.each([
    [{ reason: 'x' }, /needs either issue or labels, not both/],
    [{ issue: 'o/r#1', labels: ['wave:w2'], reason: 'x' }, /needs either issue or labels, not both/],
    [{ labels: [], reason: 'x' }, /labels must be a non-empty list of strings/],
    [{ labels: ['', 3], reason: 'x' }, /labels must be a non-empty list of strings/],
    [{ issue: 'not-a-ref', reason: 'x' }, /issue must be owner\/repo#N/],
    [{ issue: 'o/r#1', reason: '' }, /reason must be a non-empty string/],
    [{ labels: ['wave:w2'] }, /reason must be a non-empty string/],
    [{ issue: 'o/r#1', reason: 'x', until: '2026-11-06' }, /until must be an ISO date-time with an offset/],
    [{ issue: 'o/r#1', reason: 'x', extra: 1 }, /unknown field: extra/],
    [{ issue: 'o/r#1', reason: 'x', except: { issues: [] } }, /except applies only to a labels hold/],
    [{ labels: ['wave:w2'], reason: 'x', except: { issues: ['bad'] } }, /except\.issues must be a list of owner\/repo#N/],
    [{ labels: ['wave:w2'], reason: 'x', except: { nope: [] } }, /except has unknown field: nope/],
    ['o/r#1', /must be a mapping of issue or labels, reason and until/],
  ])('refuses %j', (hold, problem) => {
    expect(directivesProblems(withHolds([hold]))).toEqual([expect.stringMatching(problem)])
  })

  it('refuses a non-list value', () => {
    expect(directivesProblems(withHolds({ issue: 'o/r#1', reason: 'x' }))).toEqual([expect.stringMatching(/holds must be a list/)])
  })
})

describe('start_sequence and critical_path are record keys: a list of owner/repo#N without repeats', () => {
  it.each(['start_sequence', 'critical_path'])('accepts %s as a list of issue refs', (key) => {
    expect(directivesProblems({ ...MINIMAL, [key]: ['o/r#1', 'o/r#2'] })).toEqual([])
  })

  it.each(['start_sequence', 'critical_path'])('accepts absence of %s', (key) => {
    expect(directivesProblems({ ...MINIMAL })).toEqual([])
    expect(directivesProblems({ ...MINIMAL, [key]: [] })).toEqual([])
  })

  it.each(['start_sequence', 'critical_path'])('refuses a bad ref in %s', (key) => {
    expect(directivesProblems({ ...MINIMAL, [key]: ['o/r#1', 'nope'] })).toEqual([expect.stringMatching(/must be owner\/repo#N/)])
  })

  it.each(['start_sequence', 'critical_path'])('refuses a repeated ref in %s', (key) => {
    expect(directivesProblems({ ...MINIMAL, [key]: ['o/r#1', 'o/r#1'] })).toEqual([expect.stringMatching(/must not repeat a ref/)])
  })

  it.each(['start_sequence', 'critical_path'])('refuses a non-list %s', (key) => {
    expect(directivesProblems({ ...MINIMAL, [key]: 'o/r#1' })).toEqual([expect.stringMatching(/must be a list/)])
  })
})
