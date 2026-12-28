import { describe, expect, it } from 'vitest'

import { DAY, text, world } from './helpers.js'

// argus#409: past owner rulings kept in loop-state's SQLite db, with a short "has this been decided?" lookup.
// A lookup only informs: it grants no approval, and a ruling holds a summary and a link, never a secret.

const ISSUE = 'deanjstone-hl/argus#409'
const SOURCE = 'https://github.com/deanjstone-hl/argus/issues/409#issuecomment-1'
const DIRECTION_THREAD = 'thread-direction-0001'
const AFK_THREAD = 'thread-afk-0001'

const ruling = (overrides: Record<string, unknown> = {}) => ({
  scope: { kind: 'issue', value: ISSUE },
  question: 'Can the tick hold a slot while the owner is away?',
  ruling: 'Yes, the tick holds it until the owner answers.',
  source_link: SOURCE,
  ...overrides,
})

async function recorder() {
  const w = world({ leases: { afk: AFK_THREAD, direction: DIRECTION_THREAD } })
  const direction = await w.as('direction', DIRECTION_THREAD)
  const afk = await w.as('afk', AFK_THREAD)
  const worker = await w.as('worker')
  return { ...w, direction, afk, worker }
}

describe('owner rulings (argus#409)', () => {
  it('records a ruling and finds it by issue as an exact match', async () => {
    const { direction, afk } = await recorder()
    const recorded = await direction.ok('ruling_record', ruling())
    expect(recorded).toMatchObject({ recorded: true, ruling: { scope: { kind: 'issue', value: ISSUE }, source_link: SOURCE } })

    const found = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(found.status).toBe('match')
    expect(found.matches).toHaveLength(1)
    expect(found.matches[0]).toMatchObject({ match: 'exact', source_link: SOURCE })
  })

  it('recording the same source twice changes nothing', async () => {
    const { direction, afk } = await recorder()
    await direction.ok('ruling_record', ruling())
    const again = await direction.ok('ruling_record', ruling({ ruling: 'A different wording of the same source.' }))
    expect(again.recorded).toBe(false)

    const found = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(found.matches).toHaveLength(1)
    expect(found.matches[0].ruling).toBe('Yes, the tick holds it until the owner answers.')
  })

  it('finds a ruling by repo and by free text, marking free-text hits as similar', async () => {
    const { direction, afk } = await recorder()
    await direction.ok('ruling_record', ruling({ scope: { kind: 'repo', value: 'deanjstone-hl/argus' } }))

    const byRepo = await afk.ok('ruling_lookup', { repo: 'deanjstone-hl/argus' })
    expect(byRepo.matches[0]).toMatchObject({ match: 'exact' })

    const byText = await afk.ok('ruling_lookup', { query: 'owner away slot hold' })
    expect(byText.status).toBe('match')
    expect(byText.matches[0]).toMatchObject({ match: 'similar' })
  })

  it('returns an explicit empty result for no match, never an error', async () => {
    const { direction, afk } = await recorder()
    await direction.ok('ruling_record', ruling())
    const none = await afk.call('ruling_lookup', { query: 'kubernetes ingress certificates' })
    expect(none.isError).toBeFalsy()
    expect(JSON.parse(text(none))).toEqual({ status: 'no_match', matches: [], conflict: false, text: 'No ruling matches.' })
  })

  it('never returns a superseded ruling as current', async () => {
    const { direction, afk } = await recorder()
    const old = await direction.ok('ruling_record', ruling())
    await direction.ok('ruling_record', ruling({
      question: 'Can the tick hold a slot while the owner is away, now with a time limit?',
      ruling: 'Yes, for at most 24 hours.',
      source_link: `${SOURCE}-2`,
      supersedes: old.ruling.id,
    }))

    const found = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(found.matches.map((match: { ruling: string }) => match.ruling)).toEqual(['Yes, for at most 24 hours.'])
  })

  it('never returns an expired ruling as current', async () => {
    const { direction, afk, clock } = await recorder()
    await direction.ok('ruling_record', ruling({ expires_at: new Date(clock.now() + DAY).toISOString() }))
    expect((await afk.ok('ruling_lookup', { issue: ISSUE })).matches).toHaveLength(1)

    clock.advance(2 * DAY)
    const expired = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(expired).toMatchObject({ status: 'no_match', matches: [] })
  })

  it('flags conflicting current rulings on the same question and returns both', async () => {
    const { direction, afk } = await recorder()
    await direction.ok('ruling_record', ruling())
    await direction.ok('ruling_record', ruling({ ruling: 'No, the tick releases it.', source_link: `${SOURCE}-b` }))

    const found = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(found.conflict).toBe(true)
    expect(found.matches).toHaveLength(2)
  })

  it('returns at most 3 matches in 800 characters or less', async () => {
    const { direction, afk } = await recorder()
    for (let index = 0; index < 6; index += 1) {
      await direction.ok('ruling_record', ruling({
        question: `Owner question number ${index} about the slot hold ${'x'.repeat(150)}`,
        ruling: `Ruling ${index} ${'y'.repeat(200)}`,
        source_link: `${SOURCE}-${index}`,
      }))
    }
    const found = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(found.matches.length).toBeLessThanOrEqual(3)
    expect(JSON.stringify(found.matches).length).toBeLessThanOrEqual(800)
  })

  it('returns a ruling with every field at its limit, never an empty match', async () => {
    const { direction, afk } = await recorder()
    const fullRuling = {
      scope: { kind: 'issue', value: ISSUE },
      question: `Q${'q'.repeat(199)}`,
      ruling: `R${'r'.repeat(299)}`,
      source_link: `https://github.com/deanjstone-hl/argus/issues/409#issuecomment-${'9'.repeat(120)}`,
      re_raise_condition: `W${'w'.repeat(299)}`,
    }
    await direction.ok('ruling_record', fullRuling)
    const found = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(found.status).toBe('match')
    expect(found.matches).toHaveLength(1)
    expect(found.matches[0].ruling).toBe(fullRuling.ruling)
    expect(found.matches[0].re_raise_condition).toBe(fullRuling.re_raise_condition)
    expect(found.omitted).toBe(0)
  })

  it('says how many matches it dropped to fit the reply', async () => {
    const { direction, afk } = await recorder()
    for (let index = 0; index < 6; index += 1) {
      await direction.ok('ruling_record', ruling({
        question: `Owner question number ${index} about the slot hold ${'x'.repeat(150)}`,
        ruling: `Ruling ${index} ${'y'.repeat(200)}`,
        source_link: `${SOURCE}-${index}`,
      }))
    }
    const found = await afk.ok('ruling_lookup', { issue: ISSUE })
    expect(found.matches.length).toBeGreaterThan(0)
    expect(found.omitted).toBe(6 - found.matches.length)
    expect(found.omitted).toBeGreaterThan(0)
  })

  it('refuses a lookup with no criteria and a write holding a secret or a non-https link', async () => {
    const { direction, afk } = await recorder()
    expect((await afk.call('ruling_lookup', {})).isError).toBe(true)
    expect((await direction.call('ruling_record', ruling({ ruling: 'Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789 here.' }))).isError).toBe(true)
    expect((await direction.call('ruling_record', ruling({ source_link: 'http://example.com/a' }))).isError).toBe(true)
  })

  it('lets the direction thread record and every role look up, and refuses other roles a write', async () => {
    const { direction, afk, worker } = await recorder()
    const tools = await afk.tools()
    expect(tools).toContain('ruling_lookup')
    expect(tools).not.toContain('ruling_record')
    expect((await afk.call('ruling_record', ruling())).isError).toBe(true)
    expect((await worker.call('ruling_lookup', { issue: ISSUE })).isError).toBeFalsy()
    expect((await direction.call('ruling_record', ruling())).isError).toBeFalsy()
  })
})
