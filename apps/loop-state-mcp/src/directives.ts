import { issueKey } from './repo-names.js'

/**
 * The AFK directives record's shape. These are the rules argus-config's
 * `tests/check_directives.py` and `hooks/directives_effective.py` apply to the directives
 * file's front matter, so a record the store accepts is one the loop can read. The server
 * numbers versions, so a record carries no `version` of its own.
 */

type Mapping = Record<string, unknown>
type Check = (value: unknown, key: string, maxSlots: unknown) => string[]

/** Where a directive key may appear: the record's top level, a `host_gates.<host>` entry, or an override's `key`. */
export const KEY_PLACES = ['record', 'host_gate', 'override'] as const
export type KeyPlace = (typeof KEY_PLACES)[number]

interface KeyRule extends Partial<Record<KeyPlace, Check>> {
  required?: true
}

const HOSTS = ['wsl2', 'homelab', 'laptop']
const ORDER_GROUPS = ['bug', 'homelab', 'map_child', 'rest']
const OVERRIDE_FIELDS = ['key', 'value', 'until', 'reason']
const LIFT_FIELDS = ['slots', 'models', 'weekly_ceiling_percent']
/**
 * argus#73: the worker models a `lift_budget_rung` override may allow, matched by name: sonnet and haiku (Claude),
 * gpt (Codex) and gemini (Antigravity). Opus is never one of them.
 */
const LIFT_MODELS = ['sonnet', 'haiku', 'gpt', 'gemini'] as const
/** argus#73: the models a lift names when it leaves `models` out. */
const LIFT_DEFAULT_MODELS = ['sonnet', 'haiku'] as const
const PACE_BONUS_FIELDS = ['below_pace', 'total_cap']
const WORKER_MODEL_FIELDS = ['model', 'until']
const WORKER_MODELS = ['sonnet', 'haiku'] as const

const QUIET_WINDOW = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/
const ISSUE_REF = /^[\w.-]+\/[\w.-]+#[1-9]\d*$/
const AWARE_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/

const isMapping = (value: unknown): value is Mapping => typeof value === 'object' && value !== null && !Array.isArray(value)
const isInteger = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value)
const isPositiveInteger = (value: unknown): value is number => isInteger(value) && value > 0
const isPositiveNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
const unless = (ok: boolean, problem: string): string[] => (ok ? [] : [problem])

function untilMs(value: unknown): number | null {
  if (typeof value !== 'string' || !AWARE_DATE_TIME.test(value.trim())) return null
  const ms = Date.parse(value.trim().replace(' ', 'T'))
  return Number.isFinite(ms) ? ms : null
}

function isQuietWindow(value: unknown): boolean {
  const match = typeof value === 'string' ? QUIET_WINDOW.exec(value) : null
  return match !== null && Number(match[1]) * 60 + Number(match[2]) !== Number(match[3]) * 60 + Number(match[4])
}

/** argus#72: the owner's quiet window when the record sets none. */
export const DEFAULT_OWNER_QUIET_HOURS = '22:00-07:00'
const STANDING_ORDER_FIELDS = ['order', 'owner_quote', 'at', 'until']
const STANDING_ORDER_REQUIRED = ['order', 'owner_quote', 'at']
const DATE_TIME_SHAPE = 'an ISO date-time with an offset, e.g. 2026-11-23T05:33:00+11:00'

function standingOrderProblems(entry: unknown): string[] {
  if (!isMapping(entry)) return ['must be a mapping of order, owner_quote, at and until']
  const missing = STANDING_ORDER_REQUIRED.filter((field) => !(field in entry))
  const extra = Object.keys(entry).filter((field) => !STANDING_ORDER_FIELDS.includes(field))
  const found = [...unless(missing.length === 0, `missing field: ${missing.sort().join(', ')}`), ...unless(extra.length === 0, `unknown field: ${extra.sort().join(', ')}`)]
  if (missing.length > 0) return found
  found.push(...unless(isText(entry['order']), 'order must be a non-empty string'))
  found.push(...unless(isText(entry['owner_quote']), 'owner_quote must be a non-empty string'))
  const at = untilMs(entry['at'])
  found.push(...unless(at !== null, `at must be ${DATE_TIME_SHAPE}`))
  if ('until' in entry) {
    const until = untilMs(entry['until'])
    if (until === null) found.push(`until must be ${DATE_TIME_SHAPE}`)
    else if (at !== null && until <= at) found.push('until must be after at')
  }
  return found
}

const standingOrders: Check = (value, key) =>
  Array.isArray(value) ? value.flatMap((entry, index) => standingOrderProblems(entry).map((problem) => `${key}[${index}]: ${problem}`)) : [`${key} must be a list`]

const ownerQuietHoursCheck: Check = (value, key) =>
  unless(isQuietWindow(value), `${key} must be HH:MM-HH:MM (Sydney time, start and end differ), e.g. ${DEFAULT_OWNER_QUIET_HOURS}`)

/** config#2461, config#2616: the owner's priority class. Mirrors `parse_priority` in argus-config's `hooks/backlog-labels.py`. */
const PRIORITY_FIELDS = ['maps', 'labels', 'issues', 'paused']
const PRIORITY_ISSUE_FIELDS = ['issue', 'until']

function priorityIssueProblems(entry: unknown, index: number): string[] {
  const at = `priority.issues[${index}]`
  if (typeof entry === 'string') return unless(ISSUE_REF.test(entry), `${at} must be owner/repo#N`)
  if (!isMapping(entry)) return [`${at} must be owner/repo#N or {issue, until}`]
  const extra = Object.keys(entry).filter((field) => !PRIORITY_ISSUE_FIELDS.includes(field))
  if (extra.length > 0) return [`${at} has unknown field: ${extra.sort().join(', ')}`]
  const issue = entry['issue']
  if (typeof issue !== 'string' || !ISSUE_REF.test(issue)) return [`${at}.issue must be owner/repo#N`]
  return unless(!('until' in entry) || untilMs(entry['until']) !== null, `${at}.until must be an ISO date-time with an offset`)
}

const priorityCheck: Check = (value, key) => {
  if (!isMapping(value)) return [`${key} must be a mapping of maps, labels, issues and paused`]
  const extra = Object.keys(value).filter((field) => !PRIORITY_FIELDS.includes(field))
  if (extra.length > 0) return [`${key} has unknown field: ${extra.sort().join(', ')}`]
  const maps = 'maps' in value ? value['maps'] : []
  const labels = 'labels' in value ? value['labels'] : []
  const issues = 'issues' in value ? value['issues'] : []
  const paused = 'paused' in value ? value['paused'] : false
  const mapsOk = Array.isArray(maps) && maps.every((ref) => typeof ref === 'string' && ISSUE_REF.test(ref))
  const labelsOk = Array.isArray(labels) && labels.every(isText)
  const shape = [
    ...unless(mapsOk, `${key}.maps must be a list of owner/repo#N`),
    ...unless(labelsOk, `${key}.labels must be a list of label names`),
    ...unless(Array.isArray(issues), `${key}.issues must be a list of owner/repo#N or {issue, until}`),
    ...(Array.isArray(issues) ? issues.flatMap((entry, index) => priorityIssueProblems(entry, index)) : []),
    ...unless(typeof paused === 'boolean', `${key}.paused must be true or false`),
  ]
  if (shape.length > 0) return shape
  const hasPick = (Array.isArray(maps) && maps.length > 0) || (Array.isArray(labels) && labels.length > 0) || (Array.isArray(issues) && issues.length > 0)
  return unless(paused === false || hasPick, `${key}.paused needs at least one map, label or exempt issue, or it would leave nothing to pick`)
}

const positiveInteger: Check = (value, key) => unless(isPositiveInteger(value), `${key} must be a positive integer`)
const positiveNumber: Check = (value, key) => unless(isPositiveNumber(value), `${key} must be a positive number`)
const percentage: Check = (value, key) => unless(isPositiveNumber(value) && value <= 100, `${key} must be a percentage above 0 and at most 100`)

const listOf =
  (pattern: RegExp, shape: string): Check =>
  (value, key) =>
    Array.isArray(value)
      ? value.flatMap((entry, index) => unless(typeof entry === 'string' && pattern.test(entry), `${key}[${index}]: must be ${shape}`))
      : [`${key} must be a list`]

const uniqueListOf =
  (valid: (entry: unknown) => boolean, shape: string, noun: string): Check =>
  (value, key) => {
    if (!Array.isArray(value)) return [`${key} must be a list`]
    return [
      ...value.flatMap((entry, index) => unless(valid(entry), `${key}[${index}]: must be ${shape}`)),
      ...unless(new Set(value.map(String)).size === value.length, `${key} must not repeat a ${noun}`),
    ]
  }

const hostCaps: Check = (value, key, maxSlots) => {
  if (!isMapping(value) || Object.keys(value).length === 0 || !Object.keys(value).every((host) => HOSTS.includes(host))) {
    return [`${key} must be a mapping of wsl2, homelab and/or laptop`]
  }
  return Object.entries(value).flatMap(([host, cap]) =>
    unless(isInteger(cap) && cap >= 0 && !(isPositiveInteger(maxSlots) && cap > maxSlots), `${key}.${host} must be a non-negative integer, at most max_slots`),
  )
}

const liftCheck: Check = (value, key, maxSlots) => {
  if (!isMapping(value)) return [`${key} must be a mapping of slots, models and weekly_ceiling_percent`]
  const extra = Object.keys(value).filter((field) => !LIFT_FIELDS.includes(field))
  if (extra.length > 0) return [`${key} has unknown field: ${extra.sort().join(', ')}`]
  if (!('slots' in value)) return [`${key} needs slots`]
  if (!('weekly_ceiling_percent' in value)) return [`${key} needs weekly_ceiling_percent`]
  if (!isPositiveInteger(value['slots'])) return [`${key} slots must be a positive integer`]
  if (isPositiveInteger(maxSlots) && value['slots'] > maxSlots) return [`${key} slots must be at most max_slots`]
  const ceiling = value['weekly_ceiling_percent']
  if (!(isPositiveNumber(ceiling) && ceiling <= 100)) return [`${key} weekly_ceiling_percent must be above 0 and at most 100`]
  if ('models' in value && !modelsOf(value['models'])) return [`${key} models must be a non-empty list of sonnet, haiku, gpt and/or gemini`]
  return []
}

const paceBonusCheck: Check = (value, key, maxSlots) => {
  if (!isMapping(value)) return [`${key} must be a mapping of below_pace and total_cap`]
  const extra = Object.keys(value).filter((field) => !PACE_BONUS_FIELDS.includes(field))
  if (extra.length > 0) return [`${key} has unknown field: ${extra.sort().join(', ')}`]
  if (!('below_pace' in value)) return [`${key} needs below_pace`]
  if (!('total_cap' in value)) return [`${key} needs total_cap`]
  if (!isPositiveNumber(value['below_pace'])) return [`${key} below_pace must be a positive number`]
  if (!isPositiveInteger(value['total_cap'])) return [`${key} total_cap must be a positive integer`]
  if (isPositiveInteger(maxSlots) && value['total_cap'] < maxSlots) return [`${key} total_cap must be at least max_slots`]
  return []
}

const workerModelDefaultCheck: Check = (value, key) => {
  if (!isMapping(value)) return [`${key} must be a mapping of model and until`]
  const extra = Object.keys(value).filter((field) => !WORKER_MODEL_FIELDS.includes(field))
  if (extra.length > 0) return [`${key} has unknown field: ${extra.sort().join(', ')}`]
  const missing = WORKER_MODEL_FIELDS.filter((field) => !(field in value))
  if (missing.length > 0) return missing.map((field) => `${key} needs ${field}`)
  return [
    ...unless((WORKER_MODELS as readonly unknown[]).includes(value['model']), `${key} model must be sonnet or haiku`),
    ...unless(untilMs(value['until']) !== null, `${key} until must be ${DATE_TIME_SHAPE}`),
  ]
}

const repoHolds: Check = (value, key) =>
  Array.isArray(value)
    ? value.flatMap((hold, index) => {
        const entry = isMapping(hold) ? hold : {}
        return [
          ...unless(REPO_NAME.test(String(entry['repo'] ?? '')), `${key}[${index}]: repo must be owner/name`),
          ...unless(isText(entry['reason']), `${key}[${index}]: reason must be a non-empty string`),
        ]
      })
    : [`${key} must be a list`]

const overrideRepoHolds: Check = (value, key) =>
  unless(Array.isArray(value) && value.length > 0 && value.every((repo) => typeof repo === 'string' && REPO_NAME.test(repo)), `${key} must be a non-empty list of owner/repo`)

const hostGates: Check = (value, key, maxSlots) => {
  if (!isMapping(value) || Object.keys(value).length === 0 || !Object.keys(value).every((host) => HOSTS.includes(host))) {
    return [`${key} must be a mapping of wsl2, homelab and/or laptop`]
  }
  return Object.entries(value).flatMap(([host, entry]) => {
    if (!isMapping(entry) || Object.keys(entry).length === 0 || !Object.keys(entry).every((gate) => HOST_GATE_KEYS.includes(gate))) {
      return [`${key}.${host} must be a mapping of ${HOST_GATE_KEYS.join(', ')}`]
    }
    return Object.entries(entry).flatMap(([gate, gateValue]) => (ruleOf(gate).host_gate as Check)(gateValue, gate, maxSlots).map((problem) => `${key}.${host}.${problem}`))
  })
}

/** argus-config/1772: the fields a `budget_lift_scope` names, and the only ones it may carry. */
const LIFT_SCOPE_FIELDS: string[] = ['maps', 'issues']

const issueRefList = (value: unknown): boolean => Array.isArray(value) && value.every((ref) => typeof ref === 'string' && ISSUE_REF.test(ref))

const budgetLiftScopeCheck: Check = (value, key) => {
  if (!isMapping(value)) return [`${key} must be a mapping of maps and issues`]
  const extra = Object.keys(value).filter((field) => !LIFT_SCOPE_FIELDS.includes(field))
  const shape = [
    ...unless(extra.length === 0, `${key}: unknown field: ${extra.sort().join(', ')}`),
    ...LIFT_SCOPE_FIELDS.filter((field) => !issueRefList(value[field])).map((field) => `${key}.${field} must be a list of owner/repo#N`),
  ]
  if (shape.length > 0) return shape
  return unless(
    LIFT_SCOPE_FIELDS.some((field) => (value[field] as string[]).length > 0),
    `${key} must name at least one non-empty list: maps or issues`,
  )
}

/** argus#242: the lanes a `lane_holds` override may hold. `child` is the research child lane. */
const LANE_HOLD_LANES: string[] = ['child']

const laneHoldCheck: Check = (value, key) =>
  Array.isArray(value) && value.length > 0 && value.every((lane) => LANE_HOLD_LANES.includes(lane))
    ? []
    : [`${key} must be a non-empty list of ${LANE_HOLD_LANES.join(', ')}`]

const HOLD_FIELDS = ['issue', 'labels', 'except', 'reason', 'until']
const HOLD_EXCEPT_FIELDS = ['issues', 'maps', 'labels']

/** One `holds` entry: an issue, or every issue carrying all of `labels` (less its `except`). */
function holdProblems(entry: unknown): string[] {
  if (!isMapping(entry)) return ['must be a mapping of issue or labels, reason and until']
  const extra = Object.keys(entry).filter((field) => !HOLD_FIELDS.includes(field))
  const isIssueForm = 'issue' in entry
  if (isIssueForm === 'labels' in entry) return ['needs either issue or labels, not both']
  const shape = isIssueForm
    ? [
        ...unless(typeof entry['issue'] === 'string' && ISSUE_REF.test(entry['issue']), 'issue must be owner/repo#N'),
        ...unless(!('except' in entry), 'except applies only to a labels hold'),
      ]
    : [
        ...unless(Array.isArray(entry['labels']) && entry['labels'].length > 0 && entry['labels'].every(isText), 'labels must be a non-empty list of strings'),
        ...holdExceptProblems(entry['except']),
      ]
  return [
    ...unless(extra.length === 0, `unknown field: ${extra.sort().join(', ')}`),
    ...shape,
    ...unless(isText(entry['reason']), 'reason must be a non-empty string'),
    ...unless(!('until' in entry) || untilMs(entry['until']) !== null, 'until must be an ISO date-time with an offset, e.g. 2026-11-04T18:00:00+11:00'),
  ]
}

function holdExceptProblems(except: unknown): string[] {
  if (except === undefined) return []
  if (!isMapping(except)) return ['except must be a mapping of issues, maps and labels']
  const extra = Object.keys(except).filter((field) => !HOLD_EXCEPT_FIELDS.includes(field))
  return [
    ...unless(extra.length === 0, `except has unknown field: ${extra.sort().join(', ')}`),
    ...['issues', 'maps'].filter((field) => field in except && !issueRefList(except[field])).map((field) => `except.${field} must be a list of owner/repo#N`),
    ...unless(!('labels' in except) || (Array.isArray(except['labels']) && except['labels'].every(isText)), 'except.labels must be a list of strings'),
  ]
}

const holdsCheck: Check = (value, key) => {
  if (!Array.isArray(value)) return [`${key} must be a list`]
  return value.flatMap((entry, index) => holdProblems(entry).map((problem) => `${key}[${index}]: ${problem}`))
}

const overrides: Check = (value, key, maxSlots) => {
  if (value === null) return []
  if (!Array.isArray(value)) return [`${key} must be a list`]
  return value.flatMap((entry, index) => overrideEntryProblems(entry, maxSlots).map((problem) => `${key}[${index}]: ${problem}`))
}

/** A numeric host gate: a top-level default, a per-host value under `host_gates`, and a time-boxed override. */
const gate = (check: Check): KeyRule => ({ record: check, host_gate: check, override: check })

/**
 * Every directive key, and the check for each place it may appear. A key's places are declared here and
 * nowhere else, so a gate added as `gate(...)` is accepted at the top level, under host_gates and as an
 * override at once.
 */
const KEY_RULES = {
  cadence_minutes: { required: true, record: positiveInteger },
  max_slots: { required: true, record: positiveInteger, override: positiveInteger },
  repo_holds: { required: true, record: repoHolds, override: overrideRepoHolds },
  take_next: { required: true, record: listOf(ISSUE_REF, 'owner/repo#N') },
  ordering: { required: true, record: (value, key) => unless(Array.isArray(value) && value.every(isText), `${key} must be a list of strings`) },
  max_load: gate(positiveNumber),
  max_io_pressure: gate(percentage),
  max_memory_pressure: gate(percentage),
  max_disk_percent: gate(percentage),
  quiet_window: {
    host_gate: (value, key) => unless(isQuietWindow(value), `${key} must be HH:MM-HH:MM (Sydney time, start and end differ), e.g. 04:00-05:00`),
  },
  reserve_percent: {
    record: (value, key) => unless(typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 100, `${key} must be a percentage from 0 to below 100`),
  },
  awaiting_ci_cap: { record: (value, key) => unless(isInteger(value) && value >= 0, `${key} must be a non-negative integer`) },
  w1_cap: { record: positiveInteger },
  worker_model_default: { record: workerModelDefaultCheck },
  host_caps: { record: hostCaps, override: hostCaps },
  host_gates: { record: hostGates },
  trunk_repos: { record: listOf(REPO_NAME, 'owner/repo') },
  pr_flow_repos: { record: listOf(REPO_NAME, 'owner/repo') },
  budget_exempt_repos: { record: listOf(REPO_NAME, 'owner/repo') },
  budget_exempt_issues: { record: listOf(ISSUE_REF, 'owner/repo#N') },
  budget_exempt_slots: { record: positiveInteger },
  order_groups: { record: uniqueListOf((group) => ORDER_GROUPS.includes(String(group)), `one of ${ORDER_GROUPS.join(', ')}`, 'group') },
  map_order: { record: uniqueListOf((ref) => ISSUE_REF.test(String(ref)), 'owner/repo#N', 'map') },
  overrides: { record: overrides },
  pace_slot_bonus: { record: paceBonusCheck },
  ignore_weekly_budget: { override: (value, key) => unless(value === true, `${key} must be true`) },
  allow_lease_failover: { override: (value, key) => unless(value === true, `${key} must be true`) },
  lift_budget_rung: { override: liftCheck },
  budget_lift_scope: { override: budgetLiftScopeCheck },
  lane_holds: { override: laneHoldCheck },
  standing_orders: { record: standingOrders },
  owner_quiet_hours: { record: ownerQuietHoursCheck },
  priority: { record: priorityCheck },
  holds: { record: holdsCheck },
  start_sequence: { record: uniqueListOf((ref) => ISSUE_REF.test(String(ref)), 'owner/repo#N', 'ref') },
  critical_path: { record: uniqueListOf((ref) => ISSUE_REF.test(String(ref)), 'owner/repo#N', 'ref') },
} satisfies Record<string, KeyRule>

export type DirectiveKey = keyof typeof KEY_RULES

const ruleOf = (key: string): KeyRule => (KEY_RULES as Record<string, KeyRule>)[key] as KeyRule
const RULES = Object.entries(KEY_RULES) as [DirectiveKey, KeyRule][]
const keysIn = (place: KeyPlace): string[] => RULES.filter(([, rule]) => rule[place] !== undefined).map(([key]) => key)
const REQUIRED_KEYS = RULES.filter(([, rule]) => rule.required).map(([key]) => key)
const RECORD_KEYS = keysIn('record')
const HOST_GATE_KEYS = keysIn('host_gate')
const OVERRIDE_KEYS = keysIn('override')

/** Each directive key and the places it may appear, for clients that validate a record before sending it. */
export function directiveKeyPlaces(): Record<DirectiveKey, KeyPlace[]> {
  return Object.fromEntries(RULES.map(([key, rule]) => [key, KEY_PLACES.filter((place) => rule[place] !== undefined)])) as Record<DirectiveKey, KeyPlace[]>
}

function overrideEntryProblems(entry: unknown, maxSlots: unknown): string[] {
  if (!isMapping(entry)) return ['must be a mapping of key, value, until and reason']
  const missing = OVERRIDE_FIELDS.filter((field) => !(field in entry))
  const extra = Object.keys(entry).filter((field) => !OVERRIDE_FIELDS.includes(field))
  const found = [...unless(missing.length === 0, `missing field: ${missing.sort().join(', ')}`), ...unless(extra.length === 0, `unknown field: ${extra.sort().join(', ')}`)]
  if (missing.length > 0) return found
  const key = String(entry['key'])
  const check = OVERRIDE_KEYS.includes(key) ? ruleOf(key).override : undefined
  found.push(...(check ? check(entry['value'], key, maxSlots) : [`key must be one of ${OVERRIDE_KEYS.join(', ')}`]))
  found.push(...unless(untilMs(entry['until']) !== null, 'until must be an ISO date-time with an offset, e.g. 2026-11-04T18:00:00+11:00'))
  found.push(...unless(isText(entry['reason']), 'reason must be a non-empty string'))
  return found
}

/** Every way `record` is not a valid directives record; empty when it is valid. */
export function directivesProblems(record: unknown): string[] {
  if (!isMapping(record)) return ['record must be an object']
  const maxSlots = record['max_slots']
  return [
    ...unless(!('version' in record), 'version is assigned by the server: leave it out of the record'),
    ...REQUIRED_KEYS.filter((key) => !(key in record)).map((key) => `missing key: ${key}`),
    ...Object.entries(record).flatMap(([key, value]) => {
      if (key === 'version') return []
      if (!RECORD_KEYS.includes(key)) return [`unknown key: ${key}`]
      return (ruleOf(key).record as Check)(value, key, maxSlots)
    }),
  ]
}

const modelsOf = (value: unknown): string[] | null =>
  Array.isArray(value) && value.length > 0 && value.every((model) => (LIFT_MODELS as readonly unknown[]).includes(model))
    ? [...new Set(value as string[])]
    : null

/** The override entries for `key` in `record` that are well formed and still live at `atMs`, each with its end. */
function liveOverrides(record: unknown, key: DirectiveKey, atMs: number): { value: unknown; until: number }[] {
  if (!isMapping(record) || !Array.isArray(record['overrides'])) return []
  const check = ruleOf(key).override as Check
  return record['overrides'].flatMap((entry) => {
    if (!isMapping(entry) || entry['key'] !== key) return []
    const until = untilMs(entry['until'])
    if (until === null || atMs >= until || check(entry['value'], key, undefined).length > 0) return []
    return [{ value: entry['value'], until }]
  })
}

/** The `pace_slot_bonus` setting (argus#64): the total cap while the week's pace is below `belowPace`. */
export interface PaceSlotBonus {
  belowPace: number
  totalCap: number
}

/** argus#64: the `pace_slot_bonus` in `record`, or null when it is absent or malformed. */
export function paceSlotBonus(record: unknown): PaceSlotBonus | null {
  if (!isMapping(record) || !('pace_slot_bonus' in record) || paceBonusCheck(record['pace_slot_bonus'], 'pace_slot_bonus', undefined).length > 0) return null
  const value = record['pace_slot_bonus'] as Mapping
  return { belowPace: value['below_pace'] as number, totalCap: value['total_cap'] as number }
}

/** A live `lift_budget_rung` override (argus#73): the cap and models it sets and the weekly use it stops at. */
export interface BudgetRungLift {
  slots: number
  models: string[]
  weeklyCeilingPercent: number
  until: number
}

/**
 * argus#73: the `lift_budget_rung` override in `record` that is live at `atMs`, or null. Of several live
 * ones the one that allows the fewest slots wins, so a second entry can never widen the first. The weekly
 * ceiling is not checked here: it needs the week's use, which the store has.
 */
export function budgetRungLift(record: unknown, atMs: number): BudgetRungLift | null {
  const lifts = liveOverrides(record, 'lift_budget_rung', atMs).map(({ value, until }): BudgetRungLift => {
    const lift = value as Mapping
    return {
      slots: lift['slots'] as number,
      models: 'models' in lift ? (modelsOf(lift['models']) as string[]) : [...LIFT_DEFAULT_MODELS],
      weeklyCeilingPercent: lift['weekly_ceiling_percent'] as number,
      until,
    }
  })
  return lifts.reduce<BudgetRungLift | null>((found, lift) => (found === null || lift.slots < found.slots ? lift : found), null)
}

/** argus#64: whether a live `max_slots` override is in `record` at `atMs`; the pace bonus never moves a hand-set cap. */
export function maxSlotsOverrideLive(record: unknown, atMs: number): boolean {
  return liveOverrides(record, 'max_slots', atMs).length > 0
}

/** argus-config#1573: whether a live `ignore_weekly_budget` override is in `record` at `atMs`. */
export function ignoreWeeklyBudgetLive(record: unknown, atMs: number): boolean {
  return liveOverrides(record, 'ignore_weekly_budget', atMs).length > 0
}

/** argus-config/1772: the issues and maps a live budget lift is confined to, each as owner/repo#N. */
export interface BudgetLiftScope {
  maps: string[]
  issues: string[]
}

/**
 * argus-config/1772: the union of the live `budget_lift_scope` entries in `record` at `atMs`, or null when none
 * is live (the lift then applies to every issue, as before).
 */
export function budgetLiftScopeLive(record: unknown, atMs: number): BudgetLiftScope | null {
  const scopes = liveOverrides(record, 'budget_lift_scope', atMs).map(({ value }) => value as Mapping)
  if (scopes.length === 0) return null
  return {
    maps: [...new Set(scopes.flatMap((scope) => scope['maps'] as string[]))],
    issues: [...new Set(scopes.flatMap((scope) => scope['issues'] as string[]))],
  }
}

/** A lane held by a live `lane_holds` override, with the entry's own `until` and `reason` for the refusal text. */
export interface LaneHold {
  lane: string
  until: string
  reason: string
}

/** argus#242: the lanes held by the `lane_holds` overrides live in `record` at `atMs`. */
export function laneHoldsLive(record: unknown, atMs: number): LaneHold[] {
  if (!isMapping(record) || !Array.isArray(record['overrides'])) return []
  return record['overrides'].flatMap((entry) => {
    if (!isMapping(entry) || entry['key'] !== 'lane_holds') return []
    const until = untilMs(entry['until'])
    if (until === null || atMs >= until || laneHoldCheck(entry['value'], 'lane_holds', undefined).length > 0) return []
    return (entry['value'] as string[]).map((lane) => ({ lane, until: String(entry['until']), reason: String(entry['reason']) }))
  })
}

/** A label hold that refuses an issue: the labels it matched on, and its reason for the refusal text. */
export interface LabelHold {
  labels: string[]
  reason: string
}

const stringsOf = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : [])

/**
 * config#3189: the live `holds` entries in `record` at `atMs` that refuse `issue` carrying `labels`. A label hold
 * refuses an issue with one of its labels, unless an `except` names the issue, one of its ancestor `ancestors`
 * (maps), or one of its labels. No `until` means the hold stands; an `until` that has passed means it does not.
 */
export function labelHoldsRefusing(record: unknown, issue: string, labels: string[], ancestors: string[], atMs: number): LabelHold[] {
  if (!isMapping(record) || !Array.isArray(record['holds'])) return []
  const wanted = issueKey(issue)
  const carried = new Set(labels)
  const above = new Set(ancestors.map(issueKey))
  return record['holds'].flatMap((entry): LabelHold[] => {
    if (!isMapping(entry) || !Array.isArray(entry['labels'])) return []
    const matched = stringsOf(entry['labels']).filter((label) => carried.has(label))
    if (matched.length === 0) return []
    if (entry['until'] !== undefined) {
      const until = untilMs(entry['until'])
      if (until === null || atMs > until) return []
    }
    const except = isMapping(entry['except']) ? entry['except'] : {}
    if (stringsOf(except['issues']).map(issueKey).includes(wanted)) return []
    if (stringsOf(except['maps']).map(issueKey).some((map) => above.has(map))) return []
    if (stringsOf(except['labels']).some((label) => carried.has(label))) return []
    return [{ labels: matched, reason: String(entry['reason']) }]
  })
}

/** argus#228: whether a live `allow_lease_failover` override is in `record` at `atMs`. */
export function leaseFailoverAllowedLive(record: unknown, atMs: number): boolean {
  return liveOverrides(record, 'allow_lease_failover', atMs).length > 0
}

/** One standing order (argus#72): what the owner ordered, in their words, when, and optionally until when. */
export interface StandingOrder {
  order: string
  owner_quote: string
  at: string
  until?: string
}

/**
 * argus#72: the `standing_orders` in `record` that are in force at `atMs`, in the order written. An entry
 * whose `until` has passed (at the end itself too) is ignored, and so is one that is malformed.
 */
export function liveStandingOrders(record: unknown, atMs: number): StandingOrder[] {
  const listed = isMapping(record) ? record['standing_orders'] : undefined
  if (!Array.isArray(listed)) return []
  return listed.filter((entry): entry is StandingOrder => {
    if (standingOrderProblems(entry).length > 0) return false
    const until = (entry as Mapping)['until']
    return until === undefined || atMs < (untilMs(until) as number)
  })
}

/** argus#72: the owner's quiet window in `record` (`HH:MM-HH:MM`, Sydney time, may wrap past midnight), or the default. */
export function ownerQuietHours(record: unknown): string {
  const window = isMapping(record) ? record['owner_quiet_hours'] : undefined
  return isQuietWindow(window) ? (window as string) : DEFAULT_OWNER_QUIET_HOURS
}

/** argus#316: how many budget-exempt slots may run at once when the directives set no `budget_exempt_slots`. */
export const DEFAULT_BUDGET_EXEMPT_SLOTS = 2

/** argus#316: the `budget_exempt_slots` in `record`, or the default 2 when it is absent or malformed. */
export function budgetExemptSlots(record: unknown): number {
  const listed = isMapping(record) ? record['budget_exempt_slots'] : undefined
  return isPositiveInteger(listed) ? listed : DEFAULT_BUDGET_EXEMPT_SLOTS
}

/** argus#60: the owner-named issues in a record's `budget_exempt_issues`, sorted, without repeats. */
export function budgetExemptIssues(record: unknown): string[] {
  const listed = isMapping(record) ? record['budget_exempt_issues'] : undefined
  if (!Array.isArray(listed)) return []
  return [...new Set(listed.filter((entry): entry is string => typeof entry === 'string' && ISSUE_REF.test(entry)))].sort()
}
