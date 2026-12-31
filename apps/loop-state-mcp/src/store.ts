import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

import { applyDirectivesPatch, diffDirectives, type DirectivesChange } from './directive-patch.js'
import {
  type BudgetLiftScope,
  budgetExemptIssues,
  budgetExemptSlots,
  budgetLiftScopeLive,
  DEFAULT_BUDGET_EXEMPT_SLOTS,
  budgetRungLift,
  directivesProblems,
  ignoreWeeklyBudgetLive,
  labelHoldsRefusing,
  laneHoldsLive,
  leaseFailoverAllowedLive,
  maxSlotsOverrideLive,
  paceSlotBonus,
  type BudgetRungLift,
  type PaceSlotBonus,
} from './directives.js'
import { planRebuild, type RebuildPlan, type World } from './rebuild.js'
import {
  containsSecret,
  fitRulingReply,
  isSimilarText,
  normaliseRulingText,
  queryTerms,
  RULING_QUESTION_LIMIT,
  RULING_TEXT_LIMIT,
  type RulingReplyEntry,
} from './rulings.js'
import { issueKey, otherIssueName, repoKey } from './repo-names.js'
import type { Role } from './roles.js'
import { isGithubIssueRef, judgeResearchVerdict, readIssueWithGh, type IssueReading } from './research-verdict-gate.js'

/**
 * The loop-state db: slots, loop status, leases, Aquila's ledger and the event log the
 * quiet-tick gate reads.
 * Every write goes through a method here that names the calling role and is checked
 * against TOOL_ROLES, so the MCP layer cannot reach the db around the access rules.
 */

export const DEFAULT_CADENCE_MS = 30 * 60_000
/** Slack before a tick counts as missed: `schedule_task` fires a little late under load. */
export const DEFAULT_GRACE_MS = 5 * 60_000
/** A thread woken by POST /wake/check must answer with a model tick within this, or it is stalled (argus#831). */
export const WAKE_ACK_MS = 10 * 60_000
/**
 * argus#228 (owner decision 2): the homelab chat may be registered by the failover script once
 * the direction lease holder has been silent (no tick, no work) for this long.
 */
export const FAILOVER_REGISTER_SILENCE_MS = 20 * 60_000
/** The primary is woken anyway once the model has recorded no tick for this long, however quiet the loop is. */
export const HEARTBEAT_MS = 4 * 60 * 60_000
/**
 * argus#1167: change kinds that are never the only reason POST /wake/check wakes a thread. They are
 * Aquila's own ledger writes (an owner turn, an away note, a child's start or close): nothing in
 * them is left for a model tick to do. Next to a real reason they are left out of its name; tick_gate
 * still reports them.
 */
const isWakeNoise = (reason: string) =>
  reason === 'owner_turn' || reason === 'owner_thread_set' || reason === 'away_noted' || reason === 'promoted' || reason.startsWith('child_')

/**
 * argus#1167: a pressure level that differs from the last recorded tick wakes POST /wake/check only once
 * the check has seen the same new level for this long. Shorter than the 30 min cadence, so two polls in a
 * row at the new level always satisfy it, and a flip that is gone by the next poll never wakes.
 */
export const DEFAULT_PRESSURE_DWELL_MS = 20 * 60_000
/**
 * argus#1189: ops-hub's POST /wake/request. The same issue is refused again for this long after a request
 * was recorded, and every issue together is capped per hour, so repeated presses cannot wake Aquila in a loop.
 */
export const WAKE_REQUEST_COOLDOWN_MS = 2 * 60_000
export const WAKE_REQUEST_HOURLY_CAP = 6
const WAKE_REQUEST_WINDOW_MS = 60 * 60_000
/** status_read counts the ticks of this window, so the saving from client-recorded quiet ticks can be measured. */
const TICK_COUNT_WINDOW_MS = 7 * 24 * 60 * 60_000

/** Which roles may call each tool. The MCP layer registers a tool only for these roles. */
export const TOOL_ROLES = {
  slot_start: ['afk'],
  slot_park: ['afk'],
  slot_close: ['afk'],
  slot_free: ['afk'],
  slot_unpark: ['direction'],
  slot_report: ['worker'],
  slot_await_ci: ['worker'],
  slot_resume_ci: ['direction'],
  slot_merged: ['direction'],
  slot_list: ['afk', 'direction', 'worker'],
  slot_rebuild: ['afk', 'direction'],
  status_tick: ['afk', 'direction'],
  tick_gate: ['afk', 'direction'],
  tick_open: ['afk', 'direction'],
  status_read: ['afk', 'direction', 'worker'],
  lease_read: ['afk', 'direction'],
  lease_move: ['direction'],
  lease_release: ['direction'],
  lease_failover: ['afk', 'direction'],
  lease_reclaim: ['afk', 'direction'],
  child_start: ['direction'],
  child_close: ['direction'],
  owner_turn: ['direction'],
  owner_thread_set: ['direction'],
  away_note: ['direction'],
  relay_append: ['direction'],
  relay_read: ['afk', 'direction'],
  relay_drain: ['afk', 'direction'],
  outage_observe: ['direction'],
  ledger_read: ['direction'],
  directives_read: ['afk', 'direction'],
  directives_set: ['direction'],
  ruling_record: ['direction'],
  ruling_import: ['direction'],
  ruling_lookup: ['afk', 'direction', 'worker'],
  // Not an MCP tool: the loop-wake client's HTTP route, POST /wake/check.
  wake_check: ['afk', 'direction'],
} as const satisfies Record<string, readonly Role[]>
export type ToolName = keyof typeof TOOL_ROLES

export const SLOT_STATES = ['running', 'parked', 'ready', 'awaiting_ci', 'merged'] as const
export type SlotState = (typeof SLOT_STATES)[number]

/** Direction writes that name their caller and are checked against the direction lease (issue 439). */
export type DirectionLedgerWrite = 'slot_unpark' | 'child_start' | 'away_note' | 'outage_observe' | 'ruling_record'

/** argus-config#1169: how many slots may await CI at once when the directives set no `awaiting_ci_cap`. */
export const DEFAULT_AWAITING_CI_CAP = 3

export const REPORT_OUTCOMES = ['complete', 'needs_owner', 'failed'] as const
export type ReportOutcome = (typeof REPORT_OUTCOMES)[number]

/**
 * The window ladder (#659): ≥70% no new Opus workers, ≥85% no new slots, ≥95% gate-only ticks.
 * The weekly budget ladder (argus#62: weekly pace again, replacing #871's burn ÷ allowance) uses the same levels;
 * the effective level is the stricter of the two.
 */
export const PRESSURE_LEVELS = ['unknown', 'normal', 'no_opus', 'no_new_slots', 'gate_only'] as const
export type PressureLevel = (typeof PRESSURE_LEVELS)[number]

export type TickingRole = Exclude<Role, 'worker'>

export const CHILD_OUTCOMES = ['done', 'failed', 'abandoned'] as const
export type ChildOutcome = (typeof CHILD_OUTCOMES)[number]

/** Presence = an owner turn in the direction thread within the last 30 minutes (#660). */
export const PRESENCE_MS = 30 * 60_000

/** A refusal the caller can act on: a role rule, a bad argument, or a slot in the wrong state. */
export class Refused extends Error {}

/**
 * A refusal that keeps the lease_conflict event it recorded. It is thrown before the call
 * writes anything else, so committing the transaction commits only the event.
 */
class LeaseRefused extends Refused {}

export interface StoreOptions {
  path: string
  now?: () => number
  cadenceMs?: number
  graceMs?: number
  /** How long a pressure flip must hold before POST /wake/check wakes for it (argus#1167). 0 wakes at the first poll. */
  pressureDwellMs?: number
  /**
   * Refuse an afk slot write or an owner_turn that names no `caller_thread_id` (argus#882,
   * argus#1042). Off by default for one release: a charter that does not pass the id yet is
   * accepted with a warning event instead of stalling the loop.
   */
  requireCallerThread?: boolean
  /**
   * Refuse a call that names its own thread but arrives with no X-T3-Thread-Id header (argus#51).
   * Off by default: a caller whose headersHelper does not send it yet is accepted, as before.
   */
  requireThreadHeader?: boolean
  /**
   * argus#228 item 3: refuse lease_failover unless a live `allow_lease_failover` override is on
   * the directives record. Off by default; turned on at the cutover that replaces lease failover
   * with homelab chat registration, so it never strands the loop before that exists.
   */
  requireFailoverOverride?: boolean
  /** Where the missing-header notice goes. Default console.warn. */
  warn?: (message: string) => void
  /** argus#473: reads a child's issue for the research verdict gate. Default reads it with `gh`. */
  readIssue?: (ref: string) => IssueReading
}

/** The prefix of the `errors` entry in which the afk holder hands a homelab slot to the standby's drain (argus#57). */
const DRAIN_LEFT_MARKER = 'drain-left:'

/** Whether `text` names `issue` (both lower case) as a whole token, so `owner/repo#1` is not found in `owner/repo#10`. */
const namesIssue = (text: string, issue: string): boolean => {
  for (let at = text.indexOf(issue); at !== -1; at = text.indexOf(issue, at + 1)) {
    if (!/\d/.test(text[at + issue.length] ?? '')) return true
  }
  return false
}

/** Who is writing a slot, so the server can check the afk lease. `host` is the caller's own host, for the drain. */
export interface SlotCaller {
  caller_thread_id?: string
  host?: Host
}

/** A slot write's result: the slot, and a warning when the afk lease was not checked. */
export interface SlotWrite {
  slot: Slot
  warning?: string
}

const withWarning = (slot: Slot, warning: string | null): SlotWrite => (warning === null ? { slot } : { slot, warning })

/**
 * What slot_close and slot_free answer with (argus#1191): the slot's last row, relabelled. The
 * row is deleted, so its own `state` would read `running` and look like a refused close;
 * `previous_state` keeps what it was.
 */
export type EndedSlot = Omit<Slot, 'state'> & { state: 'closed' | 'freed'; previous_state: SlotState }
export type ClosedSlot = EndedSlot & { state: 'closed'; verified: string; closed_at: string }
export type FreedSlot = EndedSlot & { state: 'freed'; reason: string; freed_at: string }

const withEndedWarning = <T extends EndedSlot>(slot: T, warning: string | null): { slot: T; warning?: string } =>
  warning === null ? { slot } : { slot, warning }

export interface Slot {
  issue: string
  thread_id: string
  state: SlotState
  host: Host
  started_at: string
  updated_at: string
  note: string | null
  /** Tool approvals the worker thread is waiting on, as the AFK tick last read them; 0 unless the slot is running. */
  pending_approvals: number
  /** argus#1171: started for an efficiency:orchestrator issue, outside the budget ladder and the slot caps. */
  budget_exempt: boolean
  /**
   * argus-config#1688: parked while its worker waited on a tool-approval prompt. The worker is still resident and
   * resumes the moment the owner answers, so the slot keeps its place under the caps while parked or ready.
   */
  holds_place: boolean
  /** argus-config#1169: the PR URL or trunk SHA an awaiting_ci slot waits on; null in every other state. */
  ci_ref: string | null
  /** argus/56: every ref an awaiting_ci slot waits on, the last one first-class in ci_ref; empty in every other state. */
  ci_refs: string[]
  /**
   * Merge on green: the worker handed its slot over at PR ready (one slot_await_ci call with merge_on_green), so
   * Aquila moves it to `merged` after the merge or back to running on red. False for every other slot.
   */
  merge_on_green: boolean
  /** argus#229: the provider (e.g. claude, codex, antigravity) running the worker, or null when unnamed. */
  provider: string | null
  report: { outcome: ReportOutcome; note: string | null; pr: string | null; at: string } | null
}

export interface Change {
  kind: string
  issue: string | null
  role: Role
  at: string
  /** A `promoted` change only (argus#1118): the repo and the deploy tips it moved between. */
  repo?: string
  from_sha?: string | null
  to_sha?: string
  source?: string
}

/** ops-hub's report that it moved a repo's `deploy` branch (argus#1118). */
export interface PromotedInput {
  repo: string
  from_sha: string | null
  to_sha: string
  at: string
  source: 'approve' | 'webhook'
}

/**
 * The budget ladder as a wake request answers it (argus#47): the rung the slot gate enforces, and whether
 * hysteresis holds it. `budget_rung` is null while no tick has recorded a weekly figure: the ladder is unseen.
 */
export interface WakeBudget {
  budget_rung: BudgetRung | null
  budget_rung_held: boolean
}

/** The answer to a wake request (argus#1189): recorded, folded into one still pending, or refused by the rate limit. Each carries the budget rung. */
export type WakeRequestResult = WakeBudget &
  ({ recorded: true } | { recorded: false; reason: 'pending' } | { rate_limited: true; retry_after_seconds: number })

/** argus#229: a per-provider weekly usage reading or retry-after window passed on a tick. */
export interface ProviderReadingInput {
  used_percent?: number
  resets_at?: string
  window_used_percent?: number
  window_resets_at?: string
  recorded_at?: string
  out_until?: string | null
  reserve_percent?: number
  /** argus#248: the provider's usage window length in days (default 7). Its headroom is taken over this window. */
  window_days?: number
  /** argus#305: Antigravity's pools, each read and gated on its own. Only antigravity takes pools. */
  pools?: ProviderPoolReadingsInput
}

/** argus#305: a per-pool reading. `gemini` is the Gemini models; `claude_gpt` is the Claude and GPT models (one quota). */
export interface ProviderPoolReadingsInput {
  gemini?: Omit<ProviderReadingInput, 'pools'>
  claude_gpt?: Omit<ProviderReadingInput, 'pools'>
}

/** argus#229: why a provider is currently out of routing. `headroom`: over the +10 line (argus#248). */
export type ProviderDropReason = 'pace' | 'low_remaining' | 'retry_after' | 'window' | 'full_stop' | 'headroom' | 'expired'

/** argus#229: a provider's stored reading and live routing state as status_read returns it. */
export interface ProviderStatus {
  provider: string
  used_percent: number | null
  resets_at: string | null
  window_used_percent: number | null
  window_resets_at: string | null
  recorded_at: string
  age_seconds: number
  out_until: string | null
  pace: number | null
  /** argus#248: used% since reset minus elapsed% of the provider's window, in points; null without a reading. */
  headroom: number | null
  /** argus#248: the window length the headroom is taken over, in days. */
  window_days: number
  rung: BudgetRung
  in_routing: boolean
  out_reason: ProviderDropReason | null
  needs_probe: boolean
}

/** argus#230: scalar value stored in a status card figure. */
export type StatusCardFigureValue = string | number | boolean | null

/** argus#230: card figures written by Ops Manager on a tick. Chat context size is never stored here. */
export interface StatusCardInput {
  figures?: Record<string, StatusCardFigureValue>
  summary?: string
  source_host?: Host
  recorded_at?: string
}

/** argus#230: the stored status card snapshot returned by status_read. */
export interface StatusCard {
  figures: Record<string, StatusCardFigureValue>
  summary: string | null
  source_host: Host | null
  recorded_at: string
  age_seconds: number
}

export interface TickInput {
  thread_id: string
  directives_version: string
  needs_owner: string[]
  /** The total slot cap. `total_cap` is the same field under its ladder v2 name; if both are given, `total_cap` wins. */
  slot_cap?: number
  total_cap?: number
  /** Per-host caps from the directives; a host left out has none. */
  host_caps?: HostCaps
  /** Repos (`owner/repo`) whose slots sit outside the slot caps (argus#1012, #1033). Nothing else is waived. */
  budget_exempt_repos?: string[]
  errors?: string[]
  /** argus#310: lines the tick reports that are not errors (a hold, a wait reason). Carried forward by a quiet tick. */
  notes?: string[]
  window_used_percent?: number
  pressure?: PressureLevel
  /** The week's usage and when the week resets (ISO UTC); given together. */
  weekly_used_percent?: number
  weekly_resets_at?: string
  /** The share of the week held back, 0 up to 100; default 10. */
  reserve_percent?: number
  /** argus#229: per-provider readings (used, reset, out_until). Omitted providers keep their stored reading until reset. */
  provider_readings?: Record<string, ProviderReadingInput>
  /** argus#230: status card figures written by Ops Manager for the hub. Chat context size is refused. */
  status_card?: StatusCardInput
}

/** status_tick only: the count per running slot, keyed by issue. An issue left out keeps its count; 0 clears it. */
export interface StatusTickInput extends TickInput {
  pending_approvals?: Record<string, number>
}

/** Whether the ticking thread holds its role's lease. A non-holder's tick records nothing. */
export interface LeaseCheck {
  holds_lease: boolean
  lease_holder: string | null
}

export interface GateResult extends LeaseCheck {
  changed: boolean
  reasons: string[]
  changes: Change[]
  recorded: boolean
  since: string | null
}

/** Who recorded a tick: the model (tick_gate, status_tick) or the loop-wake client (POST /wake/check). */
export type TickRecorder = 'model' | 'client'

export interface WakeCheckInput {
  role: TickingRole
  host: Host
  thread_id: string
  directives_version: string
  needs_owner: string[]
  window_used_percent?: number
  weekly_used_percent?: number
  weekly_resets_at?: string
  reserve_percent?: number
  provider_readings?: Record<string, ProviderReadingInput>
  status_card?: StatusCardInput
  /** afk only: how many issues the loop could take now. */
  takeable?: number
  /** argus#1171: how many of the takeable issues carry efficiency:orchestrator. Needed to wake at no_new_slots. */
  takeable_exempt?: number
  /**
   * argus#1167, afk only: whether the host's own gates (load, memory pressure, disk, quiet window) allow a
   * start. `false` stops `free_slot` waking, since the thread could not start the slot. Left out reads as true.
   */
  host_gates_ok?: boolean
  /**
   * argus#265: the client settled this check's wake in script, without a model turn. Set only on the holder's primary
   * path: a routine wake (changed, outage, approvals, free slot, unanswered) is then cleared and recorded as a client
   * tick instead of raised. A heartbeat, a first tick, a lease move and an owner's wake request still go to a model.
   */
  settled_in_script?: boolean
}

export interface WakeResult {
  wake: boolean
  reason: string
  recorded: boolean
}

export interface Lease {
  thread_id: string
  since: string
  /** The thread a failover hands the lease back to: the last thread given it by lease_move. */
  primary_thread_id: string | null
  /** The host of the primary: lease_reclaim hands the lease to a new thread on it. Null when lease_move was given no host. */
  primary_host: Host | null
}

/** Where a slot's worker thread runs: each host's T3 lists only its own threads. */
export const HOSTS = ['wsl2', 'homelab', 'laptop'] as const
export type Host = (typeof HOSTS)[number]

export interface LeaseHandoverInput {
  role: TickingRole
  to_thread_id: string
  from_thread_id: string
  /** lease_reclaim only: the host of the thread reclaiming. A thread other than the recorded primary succeeds when this is the primary_host. */
  host?: Host
}

export interface LeaseMoveInput {
  role: TickingRole
  to_thread_id: string
  /** The host the thread taking the lease runs on; recorded as the lease's primary_host. */
  host?: Host
  from_thread_id?: string
  old_schedule_task_deleted?: boolean
}

export interface LeaseReleaseInput {
  role: TickingRole
  from_thread_id: string
  old_schedule_task_deleted?: boolean
}

export interface Child {
  thread_id: string
  purpose: string
  issue: string | null
  started_at: string
  closed_at: string | null
  outcome: ChildOutcome | null
  note: string | null
}

export type DirectivesSource = 'owner' | 'import'

/** One version of the directives record, without the record itself: the history list. */
export interface DirectivesSummary {
  version: number
  set_at: string
  set_by: string | null
  source: DirectivesSource
  reason: string
}

export interface DirectivesEntry extends DirectivesSummary {
  record: Record<string, unknown>
}

export interface OwnerPresence {
  last_turn_at: string | null
  present: boolean
  stepped_away: boolean
}

export interface AwayNote {
  at: string
  text: string
  issue: string | null
}

/** One line of the relay queue (argus#228): what the homelab chat left for the WSL2 tick. */
export interface RelayEntry {
  id: number
  at: string
  from_thread_id: string
  text: string
  issue: string | null
}

export interface Outage {
  reason: string
  opened_at: string
  closed_at: string | null
}

/**
 * Event scopes. Both gates read `loop` events; only Aquila's gate reads `direction` events
 * (lease conflicts and Aquila's own ledger), so they never wake the AFK loop.
 */
type EventScope = 'loop' | 'direction'

/**
 * Schema versions, applied in order and tracked in `PRAGMA user_version`. Later tickets
 * (leases and the ledger, argus-config#667) append a version; never edit a shipped one.
 */
export const MIGRATIONS = [
  `
  CREATE TABLE slots (
    issue          TEXT PRIMARY KEY,
    thread_id      TEXT NOT NULL,
    state          TEXT NOT NULL CHECK (state IN ('running', 'parked', 'ready')),
    started_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    note           TEXT,
    report_outcome TEXT CHECK (report_outcome IN ('complete', 'needs_owner', 'failed')),
    report_note    TEXT,
    report_pr      TEXT,
    reported_at    INTEGER
  );
  CREATE TABLE events (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    at        INTEGER NOT NULL,
    kind      TEXT NOT NULL,
    role      TEXT NOT NULL,
    issue     TEXT,
    thread_id TEXT,
    detail    TEXT
  );
  CREATE TABLE loop_status (
    role                TEXT PRIMARY KEY CHECK (role IN ('afk', 'direction')),
    thread_id           TEXT NOT NULL,
    last_tick_at        INTEGER NOT NULL,
    event_cursor        INTEGER NOT NULL,
    directives_version  TEXT NOT NULL,
    needs_owner         TEXT NOT NULL,
    slot_cap            INTEGER,
    errors              TEXT NOT NULL,
    pressure            TEXT NOT NULL,
    window_used_percent REAL
  );
  `,
  // argus-config#667: one lease per orchestrator role, and event scopes for Aquila-only events.
  `
  CREATE TABLE leases (
    role      TEXT PRIMARY KEY CHECK (role IN ('afk', 'direction')),
    thread_id TEXT NOT NULL,
    moved_at  INTEGER NOT NULL
  );
  ALTER TABLE events ADD COLUMN scope TEXT NOT NULL DEFAULT 'loop' CHECK (scope IN ('loop', 'direction'));
  `,
  // argus-config#667: Aquila's ledger. Only the direction role writes these tables.
  `
  CREATE TABLE ledger_children (
    thread_id  TEXT PRIMARY KEY,
    purpose    TEXT NOT NULL,
    issue      TEXT,
    started_at INTEGER NOT NULL,
    closed_at  INTEGER,
    outcome    TEXT CHECK (outcome IN ('done', 'failed', 'abandoned')),
    note       TEXT
  );
  CREATE TABLE ledger_owner (
    id           INTEGER PRIMARY KEY CHECK (id = 1),
    last_turn_at INTEGER NOT NULL,
    stepped_away INTEGER NOT NULL
  );
  CREATE TABLE ledger_away_notes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    at           INTEGER NOT NULL,
    text         TEXT NOT NULL,
    issue        TEXT,
    presented_at INTEGER
  );
  CREATE TABLE ledger_notified (
    class       TEXT NOT NULL CHECK (class IN ('needs_owner', 'stall', 'window')),
    item        TEXT NOT NULL,
    notified_at INTEGER NOT NULL,
    PRIMARY KEY (class, item)
  );
  CREATE TABLE ledger_outages (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    reason    TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  `,
  // argus-config#770: homelab standbys. A lease remembers its primary so a failover can hand
  // it back, and a slot records which host's T3 runs its worker.
  `
  ALTER TABLE leases ADD COLUMN primary_thread_id TEXT;
  UPDATE leases SET primary_thread_id = thread_id;
  ALTER TABLE slots ADD COLUMN host TEXT NOT NULL DEFAULT 'wsl2' CHECK (host IN ('wsl2', 'homelab'));
  `,
  // argus#831: server-decided ticks. Every tick until now was the model's own.
  `
  ALTER TABLE loop_status ADD COLUMN last_model_tick_at INTEGER;
  ALTER TABLE loop_status ADD COLUMN last_recorded_by TEXT NOT NULL DEFAULT 'model' CHECK (last_recorded_by IN ('model', 'client'));
  UPDATE loop_status SET last_model_tick_at = last_tick_at;
  CREATE TABLE ticks (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    at          INTEGER NOT NULL,
    role        TEXT NOT NULL CHECK (role IN ('afk', 'direction')),
    thread_id   TEXT NOT NULL,
    recorded_by TEXT NOT NULL CHECK (recorded_by IN ('model', 'client'))
  );
  CREATE INDEX ticks_role_at ON ticks (role, at);
  CREATE TABLE wakes (
    role          TEXT NOT NULL CHECK (role IN ('afk', 'direction')),
    thread_id     TEXT NOT NULL,
    last_wake_at  INTEGER NOT NULL,
    last_reason   TEXT NOT NULL,
    pending_since INTEGER,
    PRIMARY KEY (role, thread_id)
  );
  `,
  // argus#836: how many tool approvals a slot's worker thread is waiting on, as the AFK tick last read them.
  `
  ALTER TABLE slots ADD COLUMN pending_approvals INTEGER NOT NULL DEFAULT 0 CHECK (pending_approvals >= 0);
  `,
  // argus#861: the weekly pace ladder. window_level keeps the 5-hour side, so the effective level can be recombined.
  `
  ALTER TABLE loop_status ADD COLUMN window_level TEXT;
  ALTER TABLE loop_status ADD COLUMN weekly_used_percent REAL;
  ALTER TABLE loop_status ADD COLUMN weekly_resets_at INTEGER;
  ALTER TABLE loop_status ADD COLUMN weekly_pace REAL;
  UPDATE loop_status SET window_level = pressure;
  `,
  // argus#871: the remaining-budget ladder. Readings keep each weekly figure a tick was given,
  // so the trailing 24h burn can be taken from them; loop_status keeps the ladder's state.
  `
  CREATE TABLE weekly_readings (
    at        INTEGER NOT NULL,
    used      REAL NOT NULL,
    resets_at INTEGER NOT NULL
  );
  CREATE INDEX weekly_readings_at ON weekly_readings (at);
  ALTER TABLE loop_status ADD COLUMN host_caps TEXT;
  ALTER TABLE loop_status ADD COLUMN reserve_percent REAL;
  ALTER TABLE loop_status ADD COLUMN budget_rung TEXT;
  ALTER TABLE loop_status ADD COLUMN budget_held INTEGER;
  ALTER TABLE loop_status ADD COLUMN burn_per_day REAL;
  ALTER TABLE loop_status ADD COLUMN allowance_per_day REAL;
  ALTER TABLE loop_status ADD COLUMN budget_ratio REAL;
  `,
  // argus#1012: trunk-trial repos whose slots skip the budget ladder's cut of the total cap.
  `
  ALTER TABLE loop_status ADD COLUMN budget_exempt_repos TEXT;
  `,
  // argus#1046: a lease remembers its primary's host, so a new thread on that host can reclaim it.
  `
  ALTER TABLE leases ADD COLUMN primary_host TEXT CHECK (primary_host IN ('wsl2', 'homelab'));
  `,
  // argus#1067: the AFK directives as an owner-set record. One row per version, never edited or deleted.
  `
  CREATE TABLE directives (
    version INTEGER PRIMARY KEY CHECK (version > 0),
    record  TEXT NOT NULL,
    set_at  INTEGER NOT NULL,
    set_by  TEXT,
    source  TEXT NOT NULL CHECK (source IN ('owner', 'import')),
    reason  TEXT NOT NULL
  );
  `,
  // argus#1171: a slot started for an efficiency:orchestrator issue sits outside the budget ladder and the slot caps.
  `
  ALTER TABLE slots ADD COLUMN budget_exempt INTEGER NOT NULL DEFAULT 0 CHECK (budget_exempt IN (0, 1));
  `,
  // argus#1118: promotions ops-hub has reported. One row per repo + to_sha makes the report idempotent; the `promoted` event wakes Aquila.
  `
  CREATE TABLE promotions (
    repo     TEXT NOT NULL,
    to_sha   TEXT NOT NULL,
    from_sha TEXT,
    at       TEXT NOT NULL,
    source   TEXT NOT NULL CHECK (source IN ('approve', 'webhook')),
    PRIMARY KEY (repo, to_sha)
  );
  `,
  // argus-config#1169: the awaiting_ci slot state. A CHECK cannot be altered, so the table is rebuilt
  // with the wider list and a ci_ref column for the PR URL or SHA the slot waits on.
  `
  CREATE TABLE slots_v2 (
    issue             TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    state             TEXT NOT NULL CHECK (state IN ('running', 'parked', 'ready', 'awaiting_ci')),
    started_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    note              TEXT,
    report_outcome    TEXT CHECK (report_outcome IN ('complete', 'needs_owner', 'failed')),
    report_note       TEXT,
    report_pr         TEXT,
    reported_at       INTEGER,
    host              TEXT NOT NULL DEFAULT 'wsl2' CHECK (host IN ('wsl2', 'homelab')),
    pending_approvals INTEGER NOT NULL DEFAULT 0 CHECK (pending_approvals >= 0),
    budget_exempt     INTEGER NOT NULL DEFAULT 0 CHECK (budget_exempt IN (0, 1)),
    ci_ref            TEXT
  );
  INSERT INTO slots_v2 (issue, thread_id, state, started_at, updated_at, note, report_outcome, report_note, report_pr, reported_at, host, pending_approvals, budget_exempt)
    SELECT issue, thread_id, state, started_at, updated_at, note, report_outcome, report_note, report_pr, reported_at, host, pending_approvals, budget_exempt FROM slots;
  DROP TABLE slots;
  ALTER TABLE slots_v2 RENAME TO slots;
  `,
  // argus#50: the last time a lease's holder was seen working (an owner turn, a directives write, a child or a slot
  // write), so an owner-busy holder whose tick prompts queue behind the conversation is not read as stalled.
  `
  CREATE TABLE holder_activity (
    role      TEXT PRIMARY KEY CHECK (role IN ('afk', 'direction')),
    thread_id TEXT NOT NULL,
    at        INTEGER NOT NULL
  );
  `,
  // argus#54: the owner chat registered per host for the split tick thread. It lives beside the leases, not in
  // them, so lease_move, lease_release, lease_failover and lease_reclaim (which rewrite or delete a lease row)
  // leave it alone.
  `
  CREATE TABLE owner_threads (
    host      TEXT PRIMARY KEY CHECK (host IN ('wsl2', 'homelab')),
    thread_id TEXT NOT NULL,
    set_at    INTEGER NOT NULL
  );
  `,
  // argus#63: which ladder wrote a row's rung. A row with none was written before the pace ladder (or by the build
  // that shipped it), so its rung gives the next tick no hysteresis credit.
  `
  ALTER TABLE loop_status ADD COLUMN budget_ladder INTEGER;
  `,
  // argus-config#1688: a slot parked while its worker waits on a tool-approval prompt keeps its place under the caps.
  `
  ALTER TABLE slots ADD COLUMN holds_place INTEGER NOT NULL DEFAULT 0 CHECK (holds_place IN (0, 1));
  `,
  // argus#70: the registered owner chat's own last owner_turn, so it may call directives_set itself within the
  // presence window of that turn. Null until the chat takes a turn, and cleared when another thread replaces it.
  `
  ALTER TABLE owner_threads ADD COLUMN last_turn_at INTEGER;
  `,
  // argus#101: release by projection. Whether the rung was released because the week projects under the reserve line
  // (read back as hysteresis), and the projected end-of-week use shown beside it.
  `
  ALTER TABLE loop_status ADD COLUMN budget_released INTEGER;
  ALTER TABLE loop_status ADD COLUMN projected_week_end REAL;
  `,
  // argus#229: per-provider weekly readings (used, reset, recorded_at, out_until) and slot provider routing.
  `
  CREATE TABLE provider_readings (
    provider        TEXT PRIMARY KEY,
    used_percent    REAL,
    resets_at       INTEGER,
    recorded_at     INTEGER NOT NULL,
    out_until       INTEGER,
    reserve_percent REAL
  );
  ALTER TABLE slots ADD COLUMN provider TEXT;
  `,
  // argus#230: status card figures written by Ops Manager on loop_status, and per-provider short-window usage.
  `
  ALTER TABLE loop_status ADD COLUMN status_card TEXT;
  ALTER TABLE loop_status ADD COLUMN status_card_recorded_at INTEGER;
  ALTER TABLE provider_readings ADD COLUMN window_used_percent REAL;
  ALTER TABLE provider_readings ADD COLUMN window_resets_at INTEGER;
  `,
  // argus#94: the claim table the retired push tool wrote is dropped with it.
  `
  DROP TABLE IF EXISTS ledger_notified;
  `,
  // merge on green: a worker hands its slot over at PR ready (merge_on_green), and direction moves it to `merged`
  // once the PR merges. A CHECK cannot be altered, so the table is rebuilt with the wider state list; every
  // existing row keeps its place and its columns, with the flag off.
  `
  CREATE TABLE slots_v3 (
    issue             TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    state             TEXT NOT NULL CHECK (state IN ('running', 'parked', 'ready', 'awaiting_ci', 'merged')),
    started_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    note              TEXT,
    report_outcome    TEXT CHECK (report_outcome IN ('complete', 'needs_owner', 'failed')),
    report_note       TEXT,
    report_pr         TEXT,
    reported_at       INTEGER,
    host              TEXT NOT NULL DEFAULT 'wsl2' CHECK (host IN ('wsl2', 'homelab')),
    pending_approvals INTEGER NOT NULL DEFAULT 0 CHECK (pending_approvals >= 0),
    budget_exempt     INTEGER NOT NULL DEFAULT 0 CHECK (budget_exempt IN (0, 1)),
    ci_ref            TEXT,
    holds_place       INTEGER NOT NULL DEFAULT 0 CHECK (holds_place IN (0, 1)),
    provider          TEXT,
    merge_on_green    INTEGER NOT NULL DEFAULT 0 CHECK (merge_on_green IN (0, 1))
  );
  INSERT INTO slots_v3 (issue, thread_id, state, started_at, updated_at, note, report_outcome, report_note, report_pr, reported_at,
                        host, pending_approvals, budget_exempt, ci_ref, holds_place, provider)
    SELECT issue, thread_id, state, started_at, updated_at, note, report_outcome, report_note, report_pr, reported_at,
           host, pending_approvals, budget_exempt, ci_ref, holds_place, provider FROM slots;
  DROP TABLE slots;
  ALTER TABLE slots_v3 RENAME TO slots;
  `,
  // argus#262: a successful probe of a provider with no quota figure is a fresh reading; its time is kept here.
  `
  ALTER TABLE provider_readings ADD COLUMN probe_recorded_at INTEGER;
  `,
  // argus#228: the relay queue. The homelab owner chat appends while WSL2 is away; the WSL2 tick reads
  // and drains on return. Drained rows stay (with who drained them) until a later cleanup; reads skip them.
  `
  CREATE TABLE relay_queue (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    at             INTEGER NOT NULL,
    from_thread_id TEXT NOT NULL,
    text           TEXT NOT NULL,
    issue          TEXT,
    drained_at     INTEGER,
    drained_by     TEXT
  );
  CREATE INDEX relay_queue_pending ON relay_queue (drained_at, id);
  `,
  // argus#248: a provider's window length (its headroom runs over it) and the headroom rung its last tick set (hysteresis).
  `
  ALTER TABLE provider_readings ADD COLUMN window_days REAL;
  ALTER TABLE provider_readings ADD COLUMN headroom_rung TEXT;
  `,
  // argus#310: notes on a tick, beside errors: a hold or a wait reason is not an error.
  `
  ALTER TABLE loop_status ADD COLUMN notes TEXT NOT NULL DEFAULT '[]';
  `,
  // argus#409: past owner rulings, so "has this been decided?" is one lookup. A ruling holds a short summary and a
  // link; source_link is unique, so recording the same source twice changes nothing. A row that another row names in
  // supersedes_id is superseded; expires_at NULL never expires.
  `
  CREATE TABLE rulings (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    recorded_at        INTEGER NOT NULL,
    scope_kind         TEXT NOT NULL CHECK (scope_kind IN ('issue', 'repo', 'global')),
    scope_value        TEXT,
    question           TEXT NOT NULL,
    ruling             TEXT NOT NULL,
    source_link        TEXT NOT NULL UNIQUE,
    decided_at         INTEGER NOT NULL,
    expires_at         INTEGER,
    re_raise_condition TEXT,
    supersedes_id      INTEGER REFERENCES rulings (id),
    CHECK ((scope_kind = 'global') = (scope_value IS NULL))
  );
  CREATE INDEX rulings_supersedes ON rulings (supersedes_id);
  `,
  // argus/56: every ref a multi-repo slot waits on, as a JSON array. ci_ref stays the last ref (the push the slot names),
  // so a reader of ci_ref keeps working; a row with no ci_refs reads as [ci_ref].
  `
  ALTER TABLE slots ADD COLUMN ci_refs TEXT;
  `,
  // argus-config#481: the laptop host. Every host CHECK (slots, leases, owner_threads) lists it, and a CHECK cannot be
  // altered, so the three tables are rebuilt with the wider list. Every existing row keeps its columns and values.
  `
  CREATE TABLE slots_v4 (
    issue             TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    state             TEXT NOT NULL CHECK (state IN ('running', 'parked', 'ready', 'awaiting_ci', 'merged')),
    started_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    note              TEXT,
    report_outcome    TEXT CHECK (report_outcome IN ('complete', 'needs_owner', 'failed')),
    report_note       TEXT,
    report_pr         TEXT,
    reported_at       INTEGER,
    host              TEXT NOT NULL DEFAULT 'wsl2' CHECK (host IN ('wsl2', 'homelab', 'laptop')),
    pending_approvals INTEGER NOT NULL DEFAULT 0 CHECK (pending_approvals >= 0),
    budget_exempt     INTEGER NOT NULL DEFAULT 0 CHECK (budget_exempt IN (0, 1)),
    ci_ref            TEXT,
    holds_place       INTEGER NOT NULL DEFAULT 0 CHECK (holds_place IN (0, 1)),
    provider          TEXT,
    merge_on_green    INTEGER NOT NULL DEFAULT 0 CHECK (merge_on_green IN (0, 1)),
    ci_refs           TEXT
  );
  INSERT INTO slots_v4 (issue, thread_id, state, started_at, updated_at, note, report_outcome, report_note, report_pr, reported_at,
                        host, pending_approvals, budget_exempt, ci_ref, holds_place, provider, merge_on_green, ci_refs)
    SELECT issue, thread_id, state, started_at, updated_at, note, report_outcome, report_note, report_pr, reported_at,
           host, pending_approvals, budget_exempt, ci_ref, holds_place, provider, merge_on_green, ci_refs FROM slots;
  DROP TABLE slots;
  ALTER TABLE slots_v4 RENAME TO slots;
  CREATE TABLE leases_v2 (
    role              TEXT PRIMARY KEY CHECK (role IN ('afk', 'direction')),
    thread_id         TEXT NOT NULL,
    moved_at          INTEGER NOT NULL,
    primary_thread_id TEXT,
    primary_host      TEXT CHECK (primary_host IN ('wsl2', 'homelab', 'laptop'))
  );
  INSERT INTO leases_v2 (role, thread_id, moved_at, primary_thread_id, primary_host)
    SELECT role, thread_id, moved_at, primary_thread_id, primary_host FROM leases;
  DROP TABLE leases;
  ALTER TABLE leases_v2 RENAME TO leases;
  CREATE TABLE owner_threads_v2 (
    host         TEXT PRIMARY KEY CHECK (host IN ('wsl2', 'homelab', 'laptop')),
    thread_id    TEXT NOT NULL,
    set_at       INTEGER NOT NULL,
    last_turn_at INTEGER
  );
  INSERT INTO owner_threads_v2 (host, thread_id, set_at, last_turn_at)
    SELECT host, thread_id, set_at, last_turn_at FROM owner_threads;
  DROP TABLE owner_threads;
  ALTER TABLE owner_threads_v2 RENAME TO owner_threads;
  `,
]

const GREEN_NOTE_PATTERN = /^\s*checks green\b/i
/**
 * What an awaiting_ci slot waits on: a PR URL, the SHA of a push to the issue's own trunk repo's main,
 * or owner/repo@<40-hex SHA> for a push to another repo (argus#55: a multi-repo worker names the repo,
 * since a bare SHA means nothing outside the issue's repo). ci_ref is stored and shown as given.
 */
const CI_REF_PATTERN =
  /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*|[0-9a-f]{7,40}|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40})$/
/** Merge on green hands over only a PR, never a trunk SHA: the tick's ci-watch merges a PR, not a push. */
const PR_URL_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const ISSUE_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9]\d*$/
/** Store-only ticket identifier (argus#289): matches ticket-store's safe id under a `ticket:` prefix. */
const TICKET_PATTERN = /^ticket:[a-z0-9][a-z0-9-]*$/
const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]*$/
const STATUS_CARD_KEY_PATTERN = /^[a-z0-9][a-z0-9_.-]*$/
/** argus#230: chat context size stays in the chat line and is never stored on loop_status. */
const CONTEXT_KEY_PATTERN = /(?:^|_)context(?:$|_)/i
const CLAUDE_PROVIDER = 'claude'
/**
 * argus#248 (owner, 17 Dec 2026 21:06 AEDT): these providers take the headroom ladder of argus#247 over their own
 * window instead of the pace ladder. A provider over its line stops only its own starts (see `evaluateProviders`).
 */
/** argus#305: the synthetic provider names an Antigravity pool is stored and gated under. */
const ANTIGRAVITY_POOL_PROVIDERS = {
  gemini: 'antigravity-gemini',
  claude_gpt: 'antigravity-claude-gpt',
} as const

const CLAUDE_API_PROVIDER = 'claude-api'
const HEADROOM_PROVIDERS: ReadonlySet<string> = new Set([
  'antigravity',
  CLAUDE_API_PROVIDER,
  ANTIGRAVITY_POOL_PROVIDERS.gemini,
  ANTIGRAVITY_POOL_PROVIDERS.claude_gpt,
])

/** argus#305: the Antigravity pool a model draws on: gemini-* from the Gemini pool, claude-* and gpt-* from the shared Claude/GPT pool. */
function antigravityPoolOf(provider: string, model: string | undefined): string | null {
  if (provider !== 'antigravity' || model === undefined) return null
  if (/^gemini/i.test(model)) return ANTIGRAVITY_POOL_PROVIDERS.gemini
  if (/^(claude|gpt)/i.test(model)) return ANTIGRAVITY_POOL_PROVIDERS.claude_gpt
  return null
}
const DEFAULT_WINDOW_DAYS = 7
const MAX_WINDOW_DAYS = 366
/** argus#229 (Decision 11): a non-Claude provider leaves routing at pace above 1.25 or under 10% left (Claude follows the headroom ladder, argus#247). */
const PROVIDER_DROP_OUT_PACE = 1.25
const PROVIDER_MIN_LEFT_PERCENT = 10

type Row = Record<string, SQLInputValue>

const iso = (ms: number) => new Date(ms).toISOString()
const optionalText = (value: SQLInputValue | undefined) => (value === null || value === undefined ? null : String(value))

export function pressureFor(percent: number): PressureLevel {
  if (percent >= 95) return 'gate_only'
  if (percent >= 85) return 'no_new_slots'
  if (percent >= 70) return 'no_opus'
  return 'normal'
}

const DAY_MS = 24 * 60 * 60_000
const WEEK_MS = 7 * DAY_MS
const FIRST_HOUR_MS = 60 * 60_000
/** Readings older than a week and a day can never be a baseline, so they are dropped as new ones arrive. */
const READING_KEEP_MS = WEEK_MS + DAY_MS

/** The share of the week held back (#871): the loop plans as if the week ends at 100 - reserve % used. */
const DEFAULT_RESERVE_PERCENT = 10

/**
 * The budget ladder's edges (argus#247, owner 11 Dec 2026): headroom in percentage points, used% since the reset
 * minus elapsed% of the week. It replaces the pace ladder of argus#62 and applies from hour 0. A rung engages
 * strictly over its line and releases at 2 points under it (HYSTERESIS), so `no_opus` engages over +5 and
 * releases at +3 or below.
 */
const HEADROOM_EDGES = [
  { rung: 'no_opus', over: 5 },
  { rung: 'no_new_slots', over: 10 },
  { rung: 'gate_only', over: 15 },
] as const
const HYSTERESIS = 2
/** The ladder a row's rung came from (argus#63): 2 is the pace ladder, 3 the headroom ladder (argus#247). A row with none came from the burn ladder. */
const BUDGET_LADDER = 3
/** Pace sets a non-Claude provider's rung and drop-out only once this much of the week is gone (argus#62); Claude's headroom needs no such wait. */
const PACE_READABLE_AFTER_MS = DAY_MS

/**
 * The pace ladder codex and antigravity keep until argus#248: weekly pace above each edge steps the level up.
 * Claude follows the headroom ladder above.
 */
const PROVIDER_PACE_EDGES = [
  { rung: 'no_opus', over: 1.1 },
  { rung: 'no_new_slots', over: 1.25 },
  { rung: 'gate_only', over: 1.5 },
] as const

/** What the ladder's rung is: `normal` or a pressure level that limits starts. */
export type BudgetRung = 'normal' | (typeof HEADROOM_EDGES)[number]['rung']

const rungIndex = (rung: BudgetRung) => PRESSURE_LEVELS.indexOf(rung)
const isBudgetRung = (value: unknown): value is BudgetRung => value === 'normal' || HEADROOM_EDGES.some((edge) => edge.rung === value)

/** argus-config/1772: whether `issue`, or the `map` it is a child of, is in a live budget lift's scope. Names compare as GitHub names do. */
const inBudgetLiftScope = (scope: BudgetLiftScope, issue: string, map: string | undefined): boolean =>
  scope.issues.some((listed) => issueKey(listed) === issueKey(issue)) ||
  (map !== undefined && scope.maps.some((listed) => issueKey(listed) === issueKey(map)))

const listOrNone = (refs: string[]): string => (refs.length > 0 ? refs.join(', ') : 'none')

export interface Weekly {
  used: number
  resetsAt: number
  /** Used ÷ elapsed share of the week; null in the first hour of the week. Information only since argus#247. */
  pace: number | null
  /** Used% since reset minus elapsed% of the week, in percentage points. It drives the rung (argus#247). */
  headroom: number
  /** Trailing-24h rise in % used, per day. Null while no reading is at least 24h old. Information only since argus#62. */
  burnPerDay: number | null
  /** What the rest of the week allows per day, keeping the reserve back; 0 when none is left. Null once the week is over. */
  allowancePerDay: number | null
  /** burn ÷ allowance; null when either is unknown or the allowance is spent. Information only since argus#62. */
  ratio: number | null
  rung: BudgetRung
  /** The rung is held by hysteresis: the headroom alone would give a lower one. */
  held: boolean
  /** Projected end-of-week use: used + burn × days left. Null when the burn or the days left are unknown (argus#101). */
  projectedEnd: number | null
  reservePercent: number
}

/** A tick's resolved pressure: the effective level, and the window and weekly sides it was built from. */
interface Pressure {
  level: PressureLevel
  windowLevel: PressureLevel
  percent: number | null
  weekly: Weekly | null
  /** argus#229: multi-provider budget rung (worst provider still in routing, or gate_only on Claude full stop). */
  budgetRung?: BudgetRung | null
  /** argus#477: the pre-floor rung and level from providers still in routing, for wake and room checks. */
  routingRung?: BudgetRung | null
  routingLevel?: PressureLevel | null
}

export function weeklyPace(used: number, resetsAt: number, at: number, windowMs: number = WEEK_MS): number | null {
  const elapsedMs = Math.min(windowMs, at - (resetsAt - windowMs))
  if (elapsedMs < FIRST_HOUR_MS) return null
  return used / ((elapsedMs / windowMs) * 100)
}

/**
 * argus#247: the week's headroom in percentage points: used% since reset minus elapsed% of the week,
 * with the elapsed hours clamped to [0, the week]. It applies from hour 0.
 */
export function weeklyHeadroom(used: number, resetsAt: number, at: number, windowMs: number = WEEK_MS): number {
  const elapsedMs = Math.min(windowMs, Math.max(0, at - (resetsAt - windowMs)))
  return used - (elapsedMs / windowMs) * 100
}

/** The week's projected end use: used + burn per day × days left. Null with no burn or no days left. Information only since argus#247. */
export function projectedWeekEnd(used: number, burnPerDay: number | null, daysLeft: number): number | null {
  if (burnPerDay === null || daysLeft <= 0) return null
  return used + burnPerDay * daysLeft
}

/** The rung a weekly headroom gives, given the rung held before it. Engages strictly over an edge, releases at the edge - HYSTERESIS. */
export function budgetRungFor(headroom: number | null, prior: BudgetRung): { rung: BudgetRung; held: boolean } {
  if (headroom === null) return { rung: 'normal', held: false }
  let rung: BudgetRung = 'normal'
  let alone: BudgetRung = 'normal'
  for (const edge of HEADROOM_EDGES) {
    if (headroom > edge.over) alone = edge.rung
    if (headroom > edge.over || (rungIndex(prior) >= rungIndex(edge.rung) && headroom > edge.over - HYSTERESIS)) rung = edge.rung
  }
  return { rung, held: rung !== alone }
}

/** The rung a non-Claude provider's weekly pace gives (codex and antigravity keep the pace ladder until argus#248). */
function providerPaceRung(pace: number | null): BudgetRung {
  if (pace === null) return 'normal'
  let rung: BudgetRung = 'normal'
  for (const edge of PROVIDER_PACE_EDGES) {
    if (pace > edge.over) rung = edge.rung
  }
  return rung
}

/** The stricter of the window and weekly levels. A weekly `normal` adds no limit, so it never turns an unknown window into `normal`. */
function stricter(windowLevel: PressureLevel, weeklyLevel: PressureLevel): PressureLevel {
  if (weeklyLevel === 'normal') return windowLevel
  return PRESSURE_LEVELS.indexOf(weeklyLevel) > PRESSURE_LEVELS.indexOf(windowLevel) ? weeklyLevel : windowLevel
}

/**
 * The directives total cap under the budget ladder (argus#62): unchanged at `normal` and `no_opus` (Sonnet or Haiku
 * workers only), 0 from `no_new_slots` up, where the level already refuses new starts.
 */
export function effectiveSlotCap(slotCap: number | null, weekly: Weekly | null, lift: BudgetRungLift | null = null): number | null {
  if (weekly === null || weekly.rung === 'normal') return slotCap
  // argus#73: a live lift_budget_rung override sets the cap at no_opus and no_new_slots, never above the directives total cap.
  if (lift !== null) return slotCap === null ? lift.slots : Math.min(slotCap, lift.slots)
  if (weekly.rung === 'no_opus') return slotCap
  return 0
}

/** Why the pace bonus did or did not apply: the headroom was read, or it could not be and counts as at or below 0. */
export type PaceBonusBasis = 'headroom' | 'no_figure'

export interface PaceBonusReading {
  /** The week's headroom is at or below 0, or is unknown and so counts as at or below 0. */
  below: boolean
  basis: PaceBonusBasis
  headroom: number | null
}

/**
 * argus#247: whether the bonus applies at `at`, over the week's headroom (used% since reset minus elapsed% of the
 * week). The bonus applies only while headroom <= 0, from hour 0; day 1 is no longer exempt. The headroom is taken
 * against now, not from the tick's stored figure, so it follows the clock between ticks. Where it cannot be read it
 * counts as at or below 0: no weekly figure (none sent, or the weekly ladder is ignored), or a week that has reset
 * since the last tick. The directive keeps `below_pace` for shape compatibility; the headroom line is what gates it.
 */
export function paceBonusReading(weekly: Weekly | null, at: number): PaceBonusReading {
  if (weekly === null || weekly.resetsAt <= at) return { below: true, basis: 'no_figure', headroom: null }
  const headroom = weeklyHeadroom(weekly.used, weekly.resetsAt, at)
  return { below: headroom <= 0, basis: 'headroom', headroom }
}

/**
 * The directives total cap under the pace bonus (argus#64): `bonus.totalCap` while the week's headroom is at or
 * below 0 (argus#247), the tick's cap otherwise. It only raises a cap, never lowers one a tick already sent at the
 * bonus. A live `max_slots` override (`suspended`) is the owner's own cap and the bonus leaves it. The budget ladder
 * applies on top of this.
 */
export function paceBonusCap(slotCap: number | null, weekly: Weekly | null, bonus: PaceSlotBonus | null, suspended: boolean, at: number): number | null {
  if (slotCap === null || bonus === null || suspended) return slotCap
  return paceBonusReading(weekly, at).below ? Math.max(slotCap, bonus.totalCap) : slotCap
}

/** Per-host caps from the directives. A host left out has no cap of its own. */
export type HostCaps = Partial<Record<Host, number>>

function requireIssue(issue: string): string {
  if (!ISSUE_PATTERN.test(issue) && !TICKET_PATTERN.test(issue)) {
    throw new Refused(`issue must be owner/repo#number or ticket:<id>, got "${issue}"`)
  }
  return issue
}

function requireProvider(provider: string): string {
  if (!PROVIDER_PATTERN.test(provider)) {
    throw new Refused(`provider must be a lowercase name (e.g. claude, codex, antigravity), got "${provider}"`)
  }
  return provider
}

function requireText(value: string, field: string): string {
  if (!value.trim()) throw new Refused(`${field} must not be blank`)
  return value
}

const normaliseQueue = (issues: string[]) => [...new Set(issues.map(requireIssue))].sort()

function requireApprovalCounts(counts: Record<string, number>): [string, number][] {
  return Object.entries(counts).map(([issue, count]) => {
    if (!Number.isInteger(count) || count < 0) throw new Refused(`pending_approvals for ${issue} must be a whole number, 0 or more`)
    return [requireIssue(issue), count]
  })
}

/** argus/56: the refs a row waits on. A row written before ci_refs existed reads as its single ci_ref. */
function ciRefsOf(row: Row): string[] {
  const stored = optionalText(row.ci_refs)
  if (stored !== null) {
    const parsed: unknown = JSON.parse(stored)
    if (Array.isArray(parsed) && parsed.every((ref) => typeof ref === 'string')) return parsed
  }
  const single = optionalText(row.ci_ref)
  return single === null ? [] : [single]
}

function toSlot(row: Row): Slot {
  const outcome = optionalText(row.report_outcome) as ReportOutcome | null
  return {
    issue: String(row.issue),
    thread_id: String(row.thread_id),
    state: row.state as SlotState,
    host: String(row.host) as Host,
    started_at: iso(Number(row.started_at)),
    updated_at: iso(Number(row.updated_at)),
    note: optionalText(row.note),
    pending_approvals: Number(row.pending_approvals),
    budget_exempt: Number(row.budget_exempt) === 1,
    holds_place: Number(row.holds_place) === 1,
    ci_ref: optionalText(row.ci_ref),
    ci_refs: ciRefsOf(row),
    merge_on_green: Number(row.merge_on_green) === 1,
    provider: optionalText(row.provider),
    report: outcome
      ? { outcome, note: optionalText(row.report_note), pr: optionalText(row.report_pr), at: iso(Number(row.reported_at)) }
      : null,
  }
}

function toChild(row: Row): Child {
  return {
    thread_id: String(row.thread_id),
    purpose: String(row.purpose),
    issue: optionalText(row.issue),
    started_at: iso(Number(row.started_at)),
    closed_at: row.closed_at === null ? null : iso(Number(row.closed_at)),
    outcome: optionalText(row.outcome) as ChildOutcome | null,
    note: optionalText(row.note),
  }
}

const toAwayNote = (row: Row): AwayNote => ({ at: iso(Number(row.at)), text: String(row.text), issue: optionalText(row.issue) })

const toRelayEntry = (row: Row): RelayEntry => ({
  id: Number(row.id),
  at: iso(Number(row.at)),
  from_thread_id: String(row.from_thread_id),
  text: String(row.text),
  issue: optionalText(row.issue),
})

const toOutage = (row: Row): Outage => ({
  reason: String(row.reason),
  opened_at: iso(Number(row.opened_at)),
  closed_at: row.closed_at === null ? null : iso(Number(row.closed_at)),
})

function toChange(row: Row): Change {
  const change: Change = { kind: String(row.kind), issue: optionalText(row.issue), role: row.role as Role, at: iso(Number(row.at)) }
  if (change.kind !== 'promoted') return change
  const detail = JSON.parse(String(row.detail)) as Pick<PromotedInput, 'repo' | 'from_sha' | 'to_sha' | 'source'>
  return { ...change, repo: detail.repo, from_sha: detail.from_sha, to_sha: detail.to_sha, source: detail.source }
}

export type Store = ReturnType<typeof openStore>

export function openStore(options: StoreOptions) {
  const now = options.now ?? Date.now
  const cadenceMs = options.cadenceMs ?? DEFAULT_CADENCE_MS
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
  const pressureDwellMs = options.pressureDwellMs ?? DEFAULT_PRESSURE_DWELL_MS
  /** POST /wake/check: the new pressure level each (role, thread) has been seen at since when. In memory: a restart only restarts the dwell. */
  const pressureFlips = new Map<string, { level: PressureLevel; since: number }>()
  /** argus#51: the (role, thread) pairs already logged for sending no thread header. In memory: a restart logs them once more. */
  const headerMissingSeen = new Set<string>()
  const warn = options.warn ?? ((message: string) => console.warn(message))

  const db = new DatabaseSync(options.path)
  // busy_timeout first: switching to WAL takes a lock, and a connection opening while
  // another holds it must wait rather than fail with "database is locked".
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
  migrate(db)

  /** An IMMEDIATE transaction: a second connection waits on the write lock instead of reading a row about to change. */
  function write<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (error instanceof LeaseRefused) {
        db.exec('COMMIT')
      } else {
        db.exec('ROLLBACK')
      }
      throw error
    }
  }

  function permit(role: Role, tool: ToolName) {
    const allowed: readonly Role[] = TOOL_ROLES[tool]
    if (!allowed.includes(role)) throw new Refused(`role ${role} may not call ${tool} (allowed: ${allowed.join(', ')})`)
  }

  const insertEvent = db.prepare('INSERT INTO events (at, kind, role, issue, thread_id, detail, scope) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const record = (
    kind: string,
    role: Role,
    issue: string | null,
    threadId: string | null,
    detail: Record<string, unknown> = {},
    scope: EventScope = 'loop',
  ) => insertEvent.run(now(), kind, role, issue, threadId, JSON.stringify(detail), scope)

  const selectSlot = db.prepare('SELECT * FROM slots WHERE issue = ?')
  const selectSlots = db.prepare('SELECT * FROM slots ORDER BY started_at, issue')
  const deleteSlot = db.prepare('DELETE FROM slots WHERE issue = ?')
  const selectStatus = db.prepare('SELECT * FROM loop_status WHERE role = ?')
  const selectEventsAfter = db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id')
  const selectLoopEventsAfter = db.prepare("SELECT * FROM events WHERE id > ? AND scope = 'loop' ORDER BY id")
  const insertPromotion = db.prepare('INSERT OR IGNORE INTO promotions (repo, to_sha, from_sha, at, source) VALUES (?, ?, ?, ?, ?)')
  // argus#1189: wake requests. Pending = after the direction tick's event cursor, the same cursor `promoted` rides.
  const selectWakeRequestsAfter = db.prepare("SELECT issue FROM events WHERE id > ? AND kind = 'wake_requested' ORDER BY id")
  const selectWakeRequestPending = db.prepare(
    "SELECT 1 FROM events WHERE kind = 'wake_requested' AND issue = ? AND id > COALESCE((SELECT event_cursor FROM loop_status WHERE role = 'direction'), 0) LIMIT 1",
  )
  const selectWakeRequestLast = db.prepare("SELECT MAX(at) AS at FROM events WHERE kind = 'wake_requested' AND issue = ?")
  const selectWakeRequestsSince = db.prepare("SELECT at FROM events WHERE kind = 'wake_requested' AND at > ? ORDER BY at")
  const selectLease = db.prepare('SELECT * FROM leases WHERE role = ?')
  const selectActivity = db.prepare('SELECT * FROM holder_activity WHERE role = ?')
  const upsertActivity = db.prepare(`
    INSERT INTO holder_activity (role, thread_id, at) VALUES (?, ?, ?)
    ON CONFLICT (role) DO UPDATE SET thread_id = excluded.thread_id, at = excluded.at`)
  const upsertLease = db.prepare(`
    INSERT INTO leases (role, thread_id, moved_at, primary_thread_id, primary_host) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (role) DO UPDATE SET thread_id = excluded.thread_id, moved_at = excluded.moved_at,
                                     primary_thread_id = excluded.primary_thread_id, primary_host = excluded.primary_host`)
  const deleteLease = db.prepare('DELETE FROM leases WHERE role = ?')
  const selectOwnerThreads = db.prepare('SELECT host, thread_id FROM owner_threads')
  const selectOwnerThreadByHost = db.prepare('SELECT thread_id FROM owner_threads WHERE host = ?')
  const selectOwnerThreadById = db.prepare('SELECT 1 FROM owner_threads WHERE thread_id = ? LIMIT 1')
  const upsertOwnerThread = db.prepare(`
    INSERT INTO owner_threads (host, thread_id, set_at) VALUES (?, ?, ?)
    ON CONFLICT (host) DO UPDATE SET
      last_turn_at = CASE WHEN owner_threads.thread_id = excluded.thread_id THEN owner_threads.last_turn_at ELSE NULL END,
      thread_id = excluded.thread_id, set_at = excluded.set_at`)
  const selectOwnerThreadLastTurn = db.prepare('SELECT MAX(last_turn_at) AS last_turn_at FROM owner_threads WHERE thread_id = ?')
  const touchOwnerThreadTurn = db.prepare('UPDATE owner_threads SET last_turn_at = ? WHERE thread_id = ?')
  const insertRelay = db.prepare('INSERT INTO relay_queue (at, from_thread_id, text, issue) VALUES (?, ?, ?, ?)')
  const selectPendingRelay = db.prepare('SELECT * FROM relay_queue WHERE drained_at IS NULL ORDER BY id')
  const insertRuling = db.prepare(
    'INSERT INTO rulings (recorded_at, scope_kind, scope_value, question, ruling, source_link, decided_at, expires_at, re_raise_condition, supersedes_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const selectRulingById = db.prepare('SELECT * FROM rulings WHERE id = ?')
  const selectRulingBySource = db.prepare('SELECT * FROM rulings WHERE source_link = ?')
  /** A ruling is current when it has not expired and no other ruling names it as superseded. Superseded stays superseded. */
  const selectCurrentRulings = db.prepare(
    `SELECT * FROM rulings r
       WHERE (r.expires_at IS NULL OR r.expires_at > ?)
         AND NOT EXISTS (SELECT 1 FROM rulings s WHERE s.supersedes_id = r.id)
       ORDER BY r.decided_at DESC, r.id DESC`,
  )
  const drainRelayEntry = db.prepare('UPDATE relay_queue SET drained_at = ?, drained_by = ? WHERE id = ? AND drained_at IS NULL')
  const selectLastEvent = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events')
  const countSlots = db.prepare('SELECT state, COUNT(*) AS n FROM slots GROUP BY state')
  const countHolding = db.prepare("SELECT COUNT(*) AS n FROM slots WHERE holds_place = 1 AND state != 'running'")

  /** The name a slot is stored under: the config repo answers to two while it is renamed (argus-config#1966). */
  function slotName(issue: string): string {
    const other = otherIssueName(issue)
    return other !== null && selectSlot.get(issue) === undefined && selectSlot.get(other) !== undefined ? other : issue
  }

  function slotOrRefuse(issue: string): Row {
    const row = selectSlot.get(requireIssue(issue)) as Row | undefined
    if (!row) throw new Refused(`no slot for ${issue}`)
    return row
  }

  function requireState(row: Row, wanted: SlotState, action: string) {
    if (row.state !== wanted) throw new Refused(`cannot ${action} ${String(row.issue)}: it is ${String(row.state)}, not ${wanted}`)
  }

  interface ParsedProviderReading {
    provider: string
    used?: number
    resetsAt?: number
    windowUsed?: number
    windowResetsAt?: number
    windowDays?: number
    recordedAt?: number
    outUntil?: number | null
    reservePercent?: number
    probed?: boolean
  }

  interface StoredProviderReading {
    provider: string
    used: number | null
    resetsAt: number | null
    windowUsed: number | null
    windowResetsAt: number | null
    recordedAt: number
    probedAt: number | null
    outUntil: number | null
    reservePercent: number
    /** argus#248: the window length the headroom runs over, in days. */
    windowDays: number
    /** argus#248: the headroom rung the last tick set, which hysteresis holds from. */
    headroomRung: BudgetRung
  }

  /** argus#305: `antigravity.pools` becomes one synthetic provider per pool, read and stored like any provider. */
  function parseProviderReadings(readings: Record<string, ProviderReadingInput> | undefined): ParsedProviderReading[] {
    if (readings === undefined) return []
    const flat: Record<string, ProviderReadingInput> = {}
    for (const [rawProvider, entry] of Object.entries(readings)) {
      const { pools, ...direct } = entry
      if (pools !== undefined) {
        if (rawProvider !== 'antigravity') throw new Refused(`provider_readings.${rawProvider}: only antigravity takes pools`)
        for (const [poolName, poolEntry] of Object.entries(pools)) {
          if (poolEntry === undefined) continue
          if (!(poolName in ANTIGRAVITY_POOL_PROVIDERS)) throw new Refused(`provider_readings.antigravity.pools: unknown pool "${poolName}"`)
          flat[ANTIGRAVITY_POOL_PROVIDERS[poolName as keyof typeof ANTIGRAVITY_POOL_PROVIDERS]] = poolEntry
        }
      }
      if (Object.keys(direct).length > 0 || pools === undefined) flat[rawProvider] = direct
    }
    return parseFlatProviderReadings(flat)
  }

  function parseFlatProviderReadings(readings: Record<string, ProviderReadingInput>): ParsedProviderReading[] {
    const parsed: ParsedProviderReading[] = []
    for (const [rawProvider, entry] of Object.entries(readings)) {
      const provider = requireProvider(rawProvider)
      const {
        used_percent: used,
        resets_at: resets,
        window_used_percent: windowUsed,
        window_resets_at: windowResets,
        recorded_at: recorded,
        out_until: outUntil,
        reserve_percent: reserve,
        window_days: windowDays,
      } = entry
      if (windowDays !== undefined && (!Number.isFinite(windowDays) || windowDays <= 0 || windowDays > MAX_WINDOW_DAYS)) {
        throw new Refused(`provider_readings.${provider}.window_days must be above 0 and at most ${MAX_WINDOW_DAYS}`)
      }
      if ((used === undefined) !== (resets === undefined)) {
        throw new Refused(`provider_readings.${provider}: used_percent and resets_at must be given together`)
      }
      if (windowResets !== undefined && windowUsed === undefined) {
        throw new Refused(`provider_readings.${provider}: window_resets_at requires window_used_percent`)
      }
      if (used === undefined && outUntil === undefined && windowUsed === undefined) {
        throw new Refused(`provider_readings.${provider}: give used_percent with resets_at, window_used_percent, or out_until`)
      }
      let resetsAt: number | undefined
      if (used !== undefined && resets !== undefined) {
        if (!Number.isFinite(used) || used < 0 || used > 100) {
          throw new Refused(`provider_readings.${provider}.used_percent must be between 0 and 100`)
        }
        resetsAt = Date.parse(resets)
        if (!Number.isFinite(resetsAt)) {
          throw new Refused(`provider_readings.${provider}.resets_at must be an ISO 8601 time, got "${resets}"`)
        }
      }
      let windowResetsAt: number | undefined
      if (windowUsed !== undefined) {
        if (!Number.isFinite(windowUsed) || windowUsed < 0 || windowUsed > 100) {
          throw new Refused(`provider_readings.${provider}.window_used_percent must be between 0 and 100`)
        }
        if (windowResets !== undefined) {
          windowResetsAt = Date.parse(windowResets)
          if (!Number.isFinite(windowResetsAt)) {
            throw new Refused(`provider_readings.${provider}.window_resets_at must be an ISO 8601 time, got "${windowResets}"`)
          }
        }
      }
      let recordedAt: number | undefined
      if (recorded !== undefined) {
        recordedAt = Date.parse(recorded)
        if (!Number.isFinite(recordedAt)) {
          throw new Refused(`provider_readings.${provider}.recorded_at must be an ISO 8601 time, got "${recorded}"`)
        }
      }
      let parsedOutUntil: number | null | undefined
      if (outUntil === null) {
        parsedOutUntil = null
      } else if (outUntil !== undefined) {
        parsedOutUntil = Date.parse(outUntil)
        if (!Number.isFinite(parsedOutUntil)) {
          throw new Refused(`provider_readings.${provider}.out_until must be an ISO 8601 time, got "${outUntil}"`)
        }
      }
      let reservePercent: number | undefined
      if (reserve !== undefined) {
        if (!Number.isFinite(reserve) || reserve < 0 || reserve >= 100) {
          throw new Refused(`provider_readings.${provider}.reserve_percent must be 0 or more and under 100`)
        }
        reservePercent = reserve
      }
      parsed.push({
        provider,
        ...(used !== undefined && resetsAt !== undefined ? { used, resetsAt } : {}),
        ...(windowUsed !== undefined ? { windowUsed } : {}),
        ...(windowResetsAt !== undefined ? { windowResetsAt } : {}),
        ...(recordedAt !== undefined ? { recordedAt } : {}),
        ...(parsedOutUntil !== undefined ? { outUntil: parsedOutUntil } : {}),
        ...(reservePercent !== undefined ? { reservePercent } : {}),
        ...(windowDays !== undefined ? { windowDays } : {}),
        ...(used === undefined && windowUsed === undefined ? { probed: true } : {}),
      })
    }
    return parsed
  }

  interface StoredStatusCard {
    payload: string
    recordedAt: number
  }

  function parseStatusCard(card: StatusCardInput | undefined): StoredStatusCard | null {
    if (card === undefined) return null
    const figures: Record<string, StatusCardFigureValue> = {}
    if (card.figures !== undefined) {
      for (const [key, value] of Object.entries(card.figures)) {
        if (!STATUS_CARD_KEY_PATTERN.test(key)) {
          throw new Refused(`status_card.figures key must be lowercase letters, digits, _, - or ., got "${key}"`)
        }
        if (CONTEXT_KEY_PATTERN.test(key)) {
          throw new Refused(`status_card.figures.${key} is not stored: chat context size stays in the chat line`)
        }
        if (typeof value === 'number' && !Number.isFinite(value)) {
          throw new Refused(`status_card.figures.${key} must be a finite number`)
        }
        if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
          throw new Refused(`status_card.figures.${key} must be a string, number, boolean or null`)
        }
        figures[key] = value
      }
    }
    const summary = card.summary === undefined ? null : requireText(card.summary, 'status_card.summary')
    if (card.source_host !== undefined) requireHost(card.source_host)
    if (Object.keys(figures).length === 0 && summary === null) {
      throw new Refused('status_card must include at least one figure or a summary')
    }
    let recordedAt = now()
    if (card.recorded_at !== undefined) {
      recordedAt = Date.parse(card.recorded_at)
      if (!Number.isFinite(recordedAt)) {
        throw new Refused(`status_card.recorded_at must be an ISO 8601 time, got "${card.recorded_at}"`)
      }
    }
    return {
      payload: JSON.stringify({ figures, summary, source_host: card.source_host ?? null }),
      recordedAt,
    }
  }

  function carriedStatusCard(row: Row | undefined): StoredStatusCard | null {
    if (row?.status_card === null || row?.status_card === undefined || row?.status_card_recorded_at === null || row?.status_card_recorded_at === undefined) {
      return null
    }
    return { payload: String(row.status_card), recordedAt: Number(row.status_card_recorded_at) }
  }

  function statusCardOf(row: Row | undefined): StatusCard | null {
    const stored = carriedStatusCard(row)
    if (!stored) return null
    const parsed = JSON.parse(stored.payload) as {
      figures: Record<string, StatusCardFigureValue>
      summary: string | null
      source_host: Host | null
    }
    return {
      figures: parsed.figures,
      summary: parsed.summary,
      source_host: parsed.source_host,
      recorded_at: iso(stored.recordedAt),
      age_seconds: Math.max(0, Math.floor((now() - stored.recordedAt) / 1000)),
    }
  }

  function parseWeekly(input: TickInput, parsedProviders: ParsedProviderReading[] = []): { used: number; resetsAt: number; reservePercent?: number } | null {
    const { weekly_used_percent: used, weekly_resets_at: resets } = input
    const claudeEntry = parsedProviders.find((entry) => entry.provider === CLAUDE_PROVIDER && entry.used !== undefined && entry.resetsAt !== undefined)
    if (used === undefined && resets === undefined) {
      if (claudeEntry && claudeEntry.used !== undefined && claudeEntry.resetsAt !== undefined) {
        return { used: claudeEntry.used, resetsAt: claudeEntry.resetsAt, ...(claudeEntry.reservePercent !== undefined ? { reservePercent: claudeEntry.reservePercent } : {}) }
      }
      return null
    }
    if (used === undefined || resets === undefined) throw new Refused('weekly_used_percent and weekly_resets_at must be given together')
    if (!Number.isFinite(used) || used < 0 || used > 100) throw new Refused('weekly_used_percent must be between 0 and 100')
    const resetsAt = Date.parse(resets)
    if (!Number.isFinite(resetsAt)) throw new Refused(`weekly_resets_at must be an ISO 8601 time, got "${resets}"`)
    if (claudeEntry && (claudeEntry.used !== used || claudeEntry.resetsAt !== resetsAt)) {
      throw new Refused('provider_readings.claude contradicts weekly_used_percent / weekly_resets_at')
    }
    return { used, resetsAt }
  }

  const selectProviderReadings = db.prepare('SELECT * FROM provider_readings ORDER BY provider')
  const upsertProviderReading = db.prepare(`
    INSERT INTO provider_readings (provider, used_percent, resets_at, window_used_percent, window_resets_at, recorded_at, out_until, reserve_percent, probe_recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (provider) DO UPDATE SET
      used_percent = excluded.used_percent,
      resets_at = excluded.resets_at,
      window_used_percent = excluded.window_used_percent,
      window_resets_at = excluded.window_resets_at,
      recorded_at = excluded.recorded_at,
      out_until = excluded.out_until,
      reserve_percent = excluded.reserve_percent,
      probe_recorded_at = excluded.probe_recorded_at`)

  /** argus#248: the window length and headroom rung a tick stores; the rung is what the next tick's hysteresis holds from. */
  const setProviderHeadroom = db.prepare('UPDATE provider_readings SET window_days = ?, headroom_rung = ? WHERE provider = ?')

  /** argus#248: the headroom rung a provider's reading gives at `at`, from the rung its last tick held. */
  function headroomRungAt(entry: StoredProviderReading, at: number): BudgetRung {
    if (!HEADROOM_PROVIDERS.has(entry.provider) || entry.used === null || entry.resetsAt === null) return 'normal'
    const headroom = weeklyHeadroom(entry.used, entry.resetsAt, at, entry.windowDays * DAY_MS)
    return budgetRungFor(headroom, entry.headroomRung).rung
  }

  function storedProvidersMap(
    overlay: ParsedProviderReading[] = [],
    claudeWeekly?: { used: number; resetsAt: number; reservePercent?: number } | null,
    at: number = now(),
  ): Map<string, StoredProviderReading> {
    const map = new Map<string, StoredProviderReading>()
    for (const row of selectProviderReadings.all() as Row[]) {
      map.set(String(row.provider), {
        provider: String(row.provider),
        used: row.used_percent === null || row.used_percent === undefined ? null : Number(row.used_percent),
        resetsAt: row.resets_at === null || row.resets_at === undefined ? null : Number(row.resets_at),
        windowUsed: row.window_used_percent === null || row.window_used_percent === undefined ? null : Number(row.window_used_percent),
        windowResetsAt: row.window_resets_at === null || row.window_resets_at === undefined ? null : Number(row.window_resets_at),
        recordedAt: Number(row.recorded_at),
        probedAt: row.probe_recorded_at === null || row.probe_recorded_at === undefined ? null : Number(row.probe_recorded_at),
        outUntil: row.out_until === null || row.out_until === undefined ? null : Number(row.out_until),
        reservePercent: row.reserve_percent === null || row.reserve_percent === undefined ? DEFAULT_RESERVE_PERCENT : Number(row.reserve_percent),
        windowDays: row.window_days === null || row.window_days === undefined ? DEFAULT_WINDOW_DAYS : Number(row.window_days),
        headroomRung: isBudgetRung(row.headroom_rung) ? row.headroom_rung : 'normal',
      })
    }
    for (const entry of overlay) {
      const existing = map.get(entry.provider)
      const hasUsageReading = entry.used !== undefined || entry.windowUsed !== undefined
      const isProbe = entry.probed === true
      // argus#248: a new week starts the headroom rung from `normal`; the same week keeps the rung it held.
      const newWeek = entry.resetsAt !== undefined && existing?.resetsAt !== entry.resetsAt
      map.set(entry.provider, {
        windowDays: entry.windowDays ?? existing?.windowDays ?? DEFAULT_WINDOW_DAYS,
        headroomRung: newWeek ? 'normal' : (existing?.headroomRung ?? 'normal'),
        provider: entry.provider,
        used: entry.used !== undefined ? entry.used : (existing?.used ?? null),
        resetsAt: entry.resetsAt !== undefined ? entry.resetsAt : (existing?.resetsAt ?? null),
        windowUsed: entry.windowUsed !== undefined ? entry.windowUsed : (existing?.windowUsed ?? null),
        windowResetsAt:
          entry.windowResetsAt !== undefined
            ? entry.windowResetsAt
            : entry.windowUsed !== undefined
              ? null
              : (existing?.windowResetsAt ?? null),
        recordedAt: hasUsageReading || isProbe ? (entry.recordedAt ?? at) : (existing?.recordedAt ?? entry.recordedAt ?? at),
        probedAt: isProbe ? (entry.recordedAt ?? at) : (existing?.probedAt ?? null),
        outUntil: entry.outUntil !== undefined ? entry.outUntil : (existing?.outUntil ?? null),
        reservePercent: entry.reservePercent ?? existing?.reservePercent ?? DEFAULT_RESERVE_PERCENT,
      })
    }
    if (claudeWeekly && !overlay.some((entry) => entry.provider === CLAUDE_PROVIDER && entry.used !== undefined)) {
      const existing = map.get(CLAUDE_PROVIDER)
      if (existing || map.size > 0) {
        map.set(CLAUDE_PROVIDER, {
          provider: CLAUDE_PROVIDER,
          used: claudeWeekly.used,
          resetsAt: claudeWeekly.resetsAt,
          windowUsed: existing?.windowUsed ?? null,
          windowResetsAt: existing?.windowResetsAt ?? null,
          recordedAt: existing?.used === claudeWeekly.used && existing?.resetsAt === claudeWeekly.resetsAt ? existing.recordedAt : at,
          probedAt: existing?.probedAt ?? null,
          outUntil: existing?.outUntil ?? null,
          reservePercent: claudeWeekly.reservePercent ?? existing?.reservePercent ?? DEFAULT_RESERVE_PERCENT,
          windowDays: DEFAULT_WINDOW_DAYS,
          headroomRung: existing?.headroomRung ?? 'normal',
        })
      }
    }
    return map
  }

  /**
   * argus#237: a start on a provider that publishes no quota figure is that provider's probe. The
   * server records the reading a hand-added `{"out_until": null}` used to carry, so the provider
   * counts in routing from the start that named it and the loop routes more work to it with no
   * reading in the tick. A provider that has reported a quota figure keeps Decision 13's gate: its
   * probe is a start, but only a figure clears `needs_probe`.
   */
  function recordStartProbe(provider: string, at: number): void {
    if (provider === CLAUDE_PROVIDER) return
    const stored = (selectProviderReadings.all() as Row[]).find((row) => String(row.provider) === provider)
    const used = stored?.used_percent
    const windowUsed = stored?.window_used_percent
    if ((used !== null && used !== undefined) || (windowUsed !== null && windowUsed !== undefined)) return
    const merged = storedProvidersMap([{ provider, outUntil: null, probed: true, recordedAt: at }], null, at).get(provider)
    if (merged === undefined) return
    upsertProviderReading.run(
      merged.provider,
      merged.used,
      merged.resetsAt,
      merged.windowUsed,
      merged.windowResetsAt,
      merged.recordedAt,
      merged.outUntil,
      merged.reservePercent,
      merged.probedAt,
    )
  }

  function evaluateProvider(
    reading: StoredProviderReading,
    at: number,
    windowLevel: PressureLevel,
    claudeWeekly: Weekly | null,
    ignored: boolean,
  ): ProviderStatus {
    const age_seconds = Math.max(0, Math.floor((at - reading.recordedAt) / 1000))
    const retryActive = reading.outUntil !== null && reading.outUntil > at
    const hasReading = reading.used !== null && reading.resetsAt !== null && reading.resetsAt > at
    const isClaude = reading.provider === CLAUDE_PROVIDER
    const pace = hasReading && !ignored ? weeklyPace(reading.used as number, reading.resetsAt as number, at) : null
    const rungPace =
      hasReading && !ignored && at - ((reading.resetsAt as number) - WEEK_MS) >= PACE_READABLE_AFTER_MS ? pace : null
    const lowRemaining = hasReading && !ignored && 100 - (reading.used as number) < PROVIDER_MIN_LEFT_PERCENT
    const paceOver = rungPace !== null && rungPace > PROVIDER_DROP_OUT_PACE

    if (isClaude) {
      const claudeHeadroom = hasReading ? weeklyHeadroom(reading.used as number, reading.resetsAt as number, at) : null
      const claudeRung: BudgetRung = ignored
        ? 'normal'
        : claudeWeekly !== null && claudeWeekly.resetsAt > at
          ? claudeWeekly.rung
          : hasReading
            ? 100 - (reading.used as number) <= reading.reservePercent
              ? 'gate_only'
              : budgetRungFor(claudeHeadroom, 'normal').rung
            : 'normal'
      const fullStop = claudeRung === 'gate_only' || windowLevel === 'gate_only'
      const windowHot = windowLevel === 'no_new_slots'
      // argus#306: Claude's drop-out follows its headroom ladder (argus#247), out at no_new_slots and above, never on pace.
      const out_reason: ProviderDropReason | null = fullStop
        ? 'full_stop'
        : retryActive
          ? 'retry_after'
          : lowRemaining
            ? 'low_remaining'
            : rungIndex(claudeRung) >= rungIndex('no_new_slots')
              ? 'headroom'
              : windowHot
                ? 'window'
                : null
      return {
        provider: reading.provider,
        used_percent: reading.used,
        resets_at: reading.resetsAt === null ? null : iso(reading.resetsAt),
        window_used_percent: reading.windowUsed,
        window_resets_at: reading.windowResetsAt === null ? null : iso(reading.windowResetsAt),
        recorded_at: iso(reading.recordedAt),
        age_seconds,
        out_until: reading.outUntil === null ? null : iso(reading.outUntil),
        pace,
        headroom: claudeHeadroom,
        window_days: DEFAULT_WINDOW_DAYS,
        rung: claudeRung,
        in_routing: out_reason === null,
        out_reason,
        needs_probe: false,
      }
    }

    if (hasReading && !ignored && HEADROOM_PROVIDERS.has(reading.provider)) {
      // argus#248: the headroom ladder over the provider's own window, held by hysteresis from the last tick's rung.
      const windowMs = reading.windowDays * DAY_MS
      const headroom = weeklyHeadroom(reading.used as number, reading.resetsAt as number, at, windowMs)
      const rung: BudgetRung = lowRemaining ? 'gate_only' : budgetRungFor(headroom, reading.headroomRung).rung
      const out_reason: ProviderDropReason | null = retryActive
        ? 'retry_after'
        : lowRemaining
          ? 'low_remaining'
          : rungIndex(rung) >= rungIndex('no_new_slots')
            ? 'headroom'
            : null
      return {
        provider: reading.provider,
        used_percent: reading.used,
        resets_at: iso(reading.resetsAt as number),
        window_used_percent: reading.windowUsed,
        window_resets_at: reading.windowResetsAt === null ? null : iso(reading.windowResetsAt),
        recorded_at: iso(reading.recordedAt),
        age_seconds,
        out_until: reading.outUntil === null ? null : iso(reading.outUntil),
        pace: weeklyPace(reading.used as number, reading.resetsAt as number, at, windowMs),
        headroom,
        window_days: reading.windowDays,
        rung,
        in_routing: out_reason === null,
        out_reason,
        needs_probe: false,
      }
    }

    if (hasReading && !ignored) {
      // argus#247: codex keeps its pace rung and drop-out until it is moved to the headroom ladder.
      const rung: BudgetRung = lowRemaining ? 'gate_only' : providerPaceRung(rungPace)
      const out_reason: ProviderDropReason | null = retryActive ? 'retry_after' : lowRemaining ? 'low_remaining' : paceOver ? 'pace' : null
      return {
        provider: reading.provider,
        used_percent: reading.used,
        resets_at: iso(reading.resetsAt as number),
        window_used_percent: reading.windowUsed,
        window_resets_at: reading.windowResetsAt === null ? null : iso(reading.windowResetsAt),
        recorded_at: iso(reading.recordedAt),
        age_seconds,
        out_until: reading.outUntil === null ? null : iso(reading.outUntil),
        pace,
        headroom: null,
        window_days: reading.windowDays,
        rung,
        in_routing: out_reason === null,
        out_reason,
        needs_probe: false,
      }
    }

    // argus#262: a probe counts as fresh once it is recorded after the provider's last reset or drop-out.
    const probeCurrent = reading.probedAt !== null && reading.probedAt >= Math.max(reading.resetsAt ?? 0, reading.outUntil ?? 0)
    // argus#286 (config/2421): a claude-api credit grant whose window has ended is spent; no start until a new grant is read.
    const grantEnded = reading.provider === CLAUDE_API_PROVIDER && reading.resetsAt !== null && reading.resetsAt <= at
    const out_reason: ProviderDropReason | null = retryActive ? 'retry_after' : grantEnded ? 'expired' : null
    return {
      provider: reading.provider,
      used_percent: reading.used,
      resets_at: reading.resetsAt === null ? null : iso(reading.resetsAt),
      window_used_percent: reading.windowUsed,
      window_resets_at: reading.windowResetsAt === null ? null : iso(reading.windowResetsAt),
      recorded_at: iso(reading.recordedAt),
      age_seconds,
      out_until: reading.outUntil === null ? null : iso(reading.outUntil),
      pace: null,
      headroom: null,
      window_days: reading.windowDays,
      rung: 'normal',
      in_routing: out_reason === null,
      out_reason,
      needs_probe: !retryActive && !grantEnded && !ignored && !hasReading && !probeCurrent,
    }
  }

  function evaluateProviders(
    windowLevel: PressureLevel,
    claudeWeekly: Weekly | null,
    overlay: ParsedProviderReading[] = [],
    at: number = now(),
  ): {
    statuses: Record<string, ProviderStatus>
    multiProvider: boolean
    rung: BudgetRung | null
    level: PressureLevel | null
    routingRung: BudgetRung | null
    routingLevel: PressureLevel | null
  } {
    const ignored = weeklyBudgetIgnored()
    const map = storedProvidersMap(overlay, claudeWeekly, at)
    if (map.size === 0) return { statuses: {}, multiProvider: false, rung: null, level: null, routingRung: null, routingLevel: null }
    // argus#237: a read window says Claude itself can take work, so Claude counts beside the recorded
    // providers even with no weekly figure and no stored reading. Without this, every recorded provider
    // being out answered no_new_slots while Claude was in routing (ignore_weekly_budget live, readings
    // for Codex and Antigravity only, nothing for OpenCode).
    if (!map.has(CLAUDE_PROVIDER) && windowLevel !== 'unknown') {
      map.set(CLAUDE_PROVIDER, {
        provider: CLAUDE_PROVIDER,
        used: null,
        resetsAt: null,
        windowUsed: null,
        windowResetsAt: null,
        recordedAt: at,
        probedAt: null,
        outUntil: null,
        reservePercent: DEFAULT_RESERVE_PERCENT,
        windowDays: DEFAULT_WINDOW_DAYS,
        headroomRung: 'normal',
      })
    }
    const statuses: Record<string, ProviderStatus> = {}
    for (const [name, reading] of map) {
      statuses[name] = evaluateProvider(reading, at, windowLevel, claudeWeekly, ignored)
    }
    // argus#248: a headroom provider over its line stops only its own starts, so it sets no loop-wide rung or drop-out.
    const list = Object.values(statuses).filter((entry) => !HEADROOM_PROVIDERS.has(entry.provider))
    const hasNonClaude = list.some((entry) => entry.provider !== CLAUDE_PROVIDER)
    const claudeRetryActive = statuses[CLAUDE_PROVIDER]?.out_reason === 'retry_after'
    if (!hasNonClaude && !claudeRetryActive) {
      return { statuses, multiProvider: false, rung: null, level: null, routingRung: null, routingLevel: null }
    }
    const claude = statuses[CLAUDE_PROVIDER]
    const claudeFullStop = claude?.out_reason === 'full_stop' || windowLevel === 'gate_only'
    if (claudeFullStop) {
      return { statuses, multiProvider: true, rung: 'gate_only', level: 'gate_only', routingRung: 'gate_only', routingLevel: 'gate_only' }
    }
    const inRouting = list.filter((entry) => entry.in_routing)
    if (inRouting.length === 0) {
      return { statuses, multiProvider: true, rung: 'no_new_slots', level: 'no_new_slots', routingRung: 'no_new_slots', routingLevel: 'no_new_slots' }
    }
    let routingRung: BudgetRung = 'normal'
    for (const entry of inRouting) {
      const candidate: BudgetRung =
        entry.provider === CLAUDE_PROVIDER && windowLevel === 'no_opus' && rungIndex(entry.rung) < rungIndex('no_opus')
          ? 'no_opus'
          : entry.rung
      if (rungIndex(candidate) > rungIndex(routingRung)) routingRung = candidate
    }
    const claudeIn = inRouting.some((entry) => entry.provider === CLAUDE_PROVIDER)
    const routingLevel: PressureLevel = claudeIn ? stricter(windowLevel, routingRung) : routingRung
    // argus#477: while Claude is out on low_remaining, its own rung is the floor of the reported rung and level.
    const worstRung: BudgetRung =
      claude?.out_reason === 'low_remaining' && rungIndex(claude.rung) > rungIndex(routingRung) ? claude.rung : routingRung
    const level: PressureLevel = claudeIn ? stricter(windowLevel, worstRung) : worstRung
    return { statuses, multiProvider: true, rung: worstRung, level, routingRung, routingLevel }
  }

  const insertReading = db.prepare('INSERT INTO weekly_readings (at, used, resets_at) VALUES (?, ?, ?)')
  const pruneReadings = db.prepare('DELETE FROM weekly_readings WHERE at < ?')
  const selectBaseline = db.prepare('SELECT at, used FROM weekly_readings WHERE at >= ? AND at <= ? ORDER BY at DESC LIMIT 1')

  /**
   * The rung, from the weekly headroom (argus#247), and the burn and allowance shown beside it. The burn
   * (% of the week used per day) is the rise since the latest reading at least 24h old, per day of
   * the span between them; with no such reading there is no burn and no ratio (argus#1091). Burn,
   * allowance and ratio are information only. The allowance spent (100 - reserve used) still
   * gates whatever the headroom. The projected end of week is information only since argus#247:
   * a rung engages and releases on headroom alone.
   */
  function budgetOf(used: number, resetsAt: number, at: number, reservePercent: number, headroom: number, prior: BudgetRung): Omit<Weekly, 'used' | 'resetsAt' | 'pace' | 'headroom' | 'reservePercent'> {
    const daysLeft = (resetsAt - at) / DAY_MS
    const weekStart = resetsAt - WEEK_MS
    const allowancePerDay = daysLeft > 0 ? Math.max(0, (100 - used - reservePercent) / daysLeft) : null
    let burnPerDay: number | null = null
    if (daysLeft > 0) {
      const baseline = selectBaseline.get(weekStart, at - DAY_MS) as Row | undefined
      if (baseline) burnPerDay = Math.max(0, used - Number(baseline.used)) / ((at - Number(baseline.at)) / DAY_MS)
    }
    const ratio = burnPerDay === null || allowancePerDay === null || allowancePerDay <= 0 ? null : burnPerDay / allowancePerDay
    const projectedEnd = projectedWeekEnd(used, burnPerDay, daysLeft)
    const { rung, held } = budgetRungFor(headroom, prior)
    const spent = allowancePerDay === 0
    return { burnPerDay, allowancePerDay, ratio, rung: spent ? 'gate_only' : rung, held: spent ? false : held, projectedEnd }
  }

  const deriveWeekly = (weekly: { used: number; resetsAt: number }, reservePercent: number, prior: BudgetRung): Weekly => {
    const at = now()
    const pace = weeklyPace(weekly.used, weekly.resetsAt, at)
    const headroom = weeklyHeadroom(weekly.used, weekly.resetsAt, at)
    return { ...weekly, pace, headroom, reservePercent, ...budgetOf(weekly.used, weekly.resetsAt, at, reservePercent, headroom, prior) }
  }

  /**
   * argus#60 (argus-config#1573): the owner's time-boxed `ignore_weekly_budget` override. While it is live the
   * weekly ladder adds nothing, whatever a tick sends or an earlier tick stored, so every reader of a row's weekly
   * figures (`weeklyOf`, `pressureOf`) sees none. Read from the current directives record, as `awaitingCiCap` is.
   */
  function weeklyBudgetIgnored(): boolean {
    const row = selectCurrentDirectives.get() as Row | undefined
    return row !== undefined && ignoreWeeklyBudgetLive(JSON.parse(String(row.record)), now())
  }

  /** argus#228 item 3: whether a live `allow_lease_failover` override is on the current record. */
  function leaseFailoverAllowedNow(): boolean {
    const row = selectCurrentDirectives.get() as Row | undefined
    return row !== undefined && leaseFailoverAllowedLive(JSON.parse(String(row.record)), now())
  }

  /**
   * argus#60: the directives' `budget_exempt_issues` as written. Read from the current record, as
   * `awaitingCiCap` is, so a start needs no client flag.
   */
  function exemptIssuesOfDirectives(): string[] {
    const row = selectCurrentDirectives.get() as Row | undefined
    return row === undefined ? [] : budgetExemptIssues(JSON.parse(String(row.record)))
  }

  /**
   * config#3189: the refusal for an issue under a live label hold, or null. The caller passes the issue's labels;
   * with none passed no label hold applies. `ancestors` are the issue's maps, when the caller names one.
   */
  function labelHoldRefusal(issue: string, labels: string[] | undefined, ancestors: string[]): string | null {
    if (labels === undefined || labels.length === 0) return null
    const row = selectCurrentDirectives.get() as Row | undefined
    if (row === undefined) return null
    const [hold] = labelHoldsRefusing(JSON.parse(String(row.record)), issue, labels, ancestors, now())
    return hold === undefined ? null : `${issue} is under a label hold (${hold.labels.join(', ')}): ${hold.reason}`
  }

  /** The same, as keys for comparing: GitHub names are case-insensitive. */
  const listedExemptIssues = () => exemptIssuesOfDirectives().map(issueKey)

  /**
   * argus#316: how many budget-exempt slots may run at once, from the current directives record's
   * `budget_exempt_slots`, else the default 2. Read here, not carried on a tick, so setting the
   * directives key needs no charter or tick change.
   */
  function budgetExemptSlotLimit(): number {
    const row = selectCurrentDirectives.get() as Row | undefined
    return row === undefined ? DEFAULT_BUDGET_EXEMPT_SLOTS : budgetExemptSlots(JSON.parse(String(row.record)))
  }

  /**
   * argus#73: the time-live `lift_budget_rung` override, read from the current record as `awaitingCiCap` is. Where
   * it applies, see `liftOf`.
   */
  function budgetRungLiftOfDirectives(): BudgetRungLift | null {
    const row = selectCurrentDirectives.get() as Row | undefined
    return row === undefined ? null : budgetRungLift(JSON.parse(String(row.record)), now())
  }

  /**
   * argus#242: refuse a research child while a live `lane_holds: [child]` override is in the directives. The
   * refusal names the entry and its `until`. An owner exception naming the child's own issue lets that one start through.
   */
  function refuseIfResearchChildHeld(input: { purpose: string; issue?: string; owner_exception?: string }): void {
    if (!/\bresearch\b/i.test(input.purpose)) return
    if (input.owner_exception !== undefined && input.owner_exception === input.issue) return
    const row = selectCurrentDirectives.get() as Row | undefined
    if (row === undefined) return
    const hold = laneHoldsLive(JSON.parse(String(row.record)), now()).find((live) => live.lane === 'child')
    if (hold === undefined) return
    throw new Refused(
      `research child refused: lane_holds (child) is live until ${hold.until} (${hold.reason}); start it only with owner_exception naming its issue`,
    )
  }

  /** argus-config/1772: the time-live `budget_lift_scope` on the current record, or null when none is live. */
  function budgetLiftScopeOfDirectives(): BudgetLiftScope | null {
    const row = selectCurrentDirectives.get() as Row | undefined
    return row === undefined ? null : budgetLiftScopeLive(JSON.parse(String(row.record)), now())
  }

  /**
   * argus-config/1772: whether a live lift is what lets the budget rung through. While `ignore_weekly_budget` is live
   * that is a rung above normal on the last tick's row (the ladder itself is skipped); otherwise it is a
   * `lift_budget_rung` lifting the weekly rung now (see `liftOf`).
   */
  function budgetLiftIsLifting(status: Row, weekly: Weekly | null): boolean {
    const row = selectCurrentDirectives.get() as Row | undefined
    if (row !== undefined && ignoreWeeklyBudgetLive(JSON.parse(String(row.record)), now())) {
      return isBudgetRung(status.budget_rung) && status.budget_rung !== 'normal'
    }
    return liftOf(weekly) !== null
  }

  /**
   * argus#73: the override as it applies to `weekly`, or null. It lifts only a budget rung of no_opus or no_new_slots
   * (never normal, where there is nothing to lift, nor gate_only), of a week still running, and only while the week
   * used is under its ceiling: at the ceiling the rung applies again, with no tick needed beyond the one that
   * recorded the figure.
   */
  function liftOf(weekly: Weekly | null): BudgetRungLift | null {
    if (weekly === null || weekly.resetsAt <= now()) return null
    if (weekly.rung !== 'no_opus' && weekly.rung !== 'no_new_slots') return null
    const lift = budgetRungLiftOfDirectives()
    return lift !== null && weekly.used < lift.weeklyCeilingPercent ? lift : null
  }

  /**
   * argus#64: the directives' `pace_slot_bonus` and whether a live `max_slots` override suspends it, read from the
   * current record as `awaitingCiCap` is, so a start needs no client flag.
   */
  function paceBonusOfDirectives(): { bonus: PaceSlotBonus | null; suspended: boolean } {
    const row = selectCurrentDirectives.get() as Row | undefined
    if (row === undefined) return { bonus: null, suspended: false }
    const record = JSON.parse(String(row.record))
    return { bonus: paceSlotBonus(record), suspended: maxSlotsOverrideLive(record, now()) }
  }

  /** The tick's total cap with the pace bonus applied, before the budget ladder: what the server counts the slots against. */
  function bonusCapOf(slotCap: number | null, weekly: Weekly | null): number | null {
    const { bonus, suspended } = paceBonusOfDirectives()
    return paceBonusCap(slotCap, weekly, bonus, suspended, now())
  }

  /**
   * The directives total cap under the pace bonus, the budget ladder and any live override: `effectiveSlotCap` with
   * the bonus applied first and the override after.
   */
  const effectiveCapOf = (slotCap: number | null, weekly: Weekly | null, budgetRung: BudgetRung | null = weekly?.rung ?? null) => {
    const rung = budgetRung ?? weekly?.rung ?? null
    if (weekly === null && (rung === 'no_new_slots' || rung === 'gate_only')) return 0
    // The global rung drives the cap; weekly may carry Claude's own rung (argus#252).
    const forCap = weekly !== null && rung !== null && rung !== weekly.rung ? { ...weekly, rung } : weekly
    return effectiveSlotCap(bonusCapOf(slotCap, weekly), forCap, liftOf(forCap))
  }

  /** What status_read shows of the pace bonus (argus#64) and why the effective cap is what it is. */
  function slotCapShown(slotCap: number | null, weekly: Weekly | null, budgetRung: BudgetRung | null = weekly?.rung ?? null) {
    const { bonus, suspended } = paceBonusOfDirectives()
    const at = now()
    const base = paceBonusCap(slotCap, weekly, bonus, suspended, at)
    const effective = effectiveCapOf(slotCap, weekly, budgetRung)
    const rung = budgetRung ?? weekly?.rung ?? null
    const reading = bonus === null ? null : paceBonusReading(weekly, at)
    const active = slotCap !== null && base !== null && base > slotCap
    const headroomText =
      reading?.headroom === null || reading === null
        ? null
        : `${reading.headroom > 0 ? '+' : ''}${Number(reading.headroom.toFixed(2))}`
    const basisText =
      reading === null || bonus === null
        ? ''
        : reading.basis === 'headroom'
          ? `headroom ${headroomText} ${reading.below ? 'is at or below' : 'is above'} 0`
          : `no headroom to read (no weekly figure, or the weekly ladder is ignored), so it counts as at or below 0`
    let reason: string
    if (slotCap === null) reason = 'no total cap recorded yet'
    else if (rung !== null && (rung === 'no_new_slots' || rung === 'gate_only') && liftOf(weekly) === null) {
      reason = `budget rung ${rung}: no new slots (cap 0)`
    } else if (weekly !== null && liftOf(weekly) !== null) reason = `budget override: the cap is ${effective} at rung ${rung ?? weekly.rung}`
    else if (bonus === null) reason = `total cap ${slotCap} from the tick`
    else if (suspended) reason = `total cap ${slotCap} from the tick: a max_slots override is live, so the pace bonus is off`
    else if (active) reason = `pace bonus: ${basisText}, so the total cap is ${base} (the tick sent ${slotCap})`
    else reason = `total cap ${slotCap} from the tick: ${basisText}`
    return {
      pace_slot_bonus: bonus === null ? null : { below_pace: bonus.belowPace, total_cap: bonus.totalCap },
      pace_slot_bonus_active: active,
      pace_slot_bonus_suspended: bonus !== null && suspended,
      slot_cap_reason: reason,
    }
  }

  /** What status_read shows of the override (argus#73): the live entry, and whether it is lifting the rung right now. */
  function budgetOverrideShown(weekly: Weekly | null) {
    const lift = budgetRungLiftOfDirectives()
    return {
      budget_override_until: lift === null ? null : iso(lift.until),
      budget_override_slots: lift?.slots ?? null,
      budget_override_models: lift?.models ?? null,
      budget_override_ceiling_percent: lift?.weeklyCeilingPercent ?? null,
      budget_override_active: liftOf(weekly) !== null,
    }
  }

  /** Why a live override no longer lifts the rung, for the refusal's tail: the week used reached its ceiling. Else ''. */
  function liftEndedNote(weekly: Weekly | null): string {
    if (weekly === null || weekly.resetsAt <= now() || (weekly.rung !== 'no_opus' && weekly.rung !== 'no_new_slots')) return ''
    const lift = budgetRungLiftOfDirectives()
    if (lift === null || weekly.used < lift.weeklyCeilingPercent) return ''
    return ` (budget override ended: the week used ${weekly.used}% reached its ${lift.weeklyCeilingPercent}% ceiling)`
  }

  /** The weekly side of a level: a lifted no_new_slots is no_opus, so Opus stays barred while starts are allowed. */
  const weeklyLevelOf = (weekly: Weekly): PressureLevel => (weekly.rung === 'no_new_slots' && liftOf(weekly) !== null ? 'no_opus' : weekly.rung)

  const weeklyOf = (row: Row): Weekly | null =>
    row.weekly_used_percent === null || row.weekly_used_percent === undefined || weeklyBudgetIgnored()
      ? null
      : {
          used: Number(row.weekly_used_percent),
          resetsAt: Number(row.weekly_resets_at),
          pace: row.weekly_pace === null ? null : Number(row.weekly_pace),
          headroom: weeklyHeadroom(Number(row.weekly_used_percent), Number(row.weekly_resets_at), now()),
          burnPerDay: row.burn_per_day === null || row.burn_per_day === undefined ? null : Number(row.burn_per_day),
          allowancePerDay: row.allowance_per_day === null || row.allowance_per_day === undefined ? null : Number(row.allowance_per_day),
          ratio: row.budget_ratio === null || row.budget_ratio === undefined ? null : Number(row.budget_ratio),
          rung: isBudgetRung(row.budget_rung) ? row.budget_rung : 'normal',
          held: Number(row.budget_held ?? 0) === 1,
          projectedEnd: row.projected_week_end === null || row.projected_week_end === undefined ? null : Number(row.projected_week_end),
          reservePercent: row.reserve_percent === null || row.reserve_percent === undefined ? DEFAULT_RESERVE_PERCENT : Number(row.reserve_percent),
        }

  /**
   * The rung a row last held, unless its week is over (a new week starts with no rung to hold) or another ladder
   * wrote it (argus#63): an old burn rung says nothing about a pace, so it earns no hysteresis.
   */
  const heldRungOf = (row: Row | undefined): BudgetRung => {
    if (row !== undefined && Number(row.budget_ladder ?? 0) !== BUDGET_LADDER) return 'normal'
    const weekly = row ? weeklyOf(row) : null
    return weekly !== null && weekly.resetsAt > now() ? weekly.rung : 'normal'
  }

  function requireReserve(percent: number | undefined): number | undefined {
    if (percent === undefined) return undefined
    if (!Number.isFinite(percent) || percent < 0 || percent >= 100) throw new Refused('reserve_percent must be 0 or more and under 100')
    return percent
  }

  /** What a tick last recorded, read back from its loop_status row. */
  function pressureOf(row: Row): Pressure {
    const windowLevel = (row.window_level ?? row.pressure) as PressureLevel
    const weekly = weeklyOf(row)
    const percent = row.window_used_percent === null ? null : Number(row.window_used_percent)
    const multi = evaluateProviders(windowLevel, weekly)
    if (multi.multiProvider && multi.rung !== null && multi.level !== null) {
      // Keep Claude's own rung/held for hysteresis; the global rung is reported separately (argus#252).
      return {
        level: multi.level,
        windowLevel,
        percent,
        weekly,
        budgetRung: multi.rung,
        routingRung: multi.routingRung,
        routingLevel: multi.routingLevel,
      }
    }
    // The stored level is the stricter of the window and weekly sides: while the weekly side is ignored, only the window's counts,
    // and while a lift_budget_rung override lifts it (argus#73), the window's against the lifted weekly side.
    const level = weeklyBudgetIgnored()
      ? windowLevel
      : weekly !== null && liftOf(weekly) !== null
        ? stricter(windowLevel, weeklyLevelOf(weekly))
        : // A tick recorded under the override stored the lifted level: once it no longer lifts, the rung's own level is the floor again.
          weekly !== null && weekly.rung === 'no_new_slots' && weekly.resetsAt > now()
          ? stricter(row.pressure as PressureLevel, 'no_new_slots')
          : (row.pressure as PressureLevel)
    return { level, windowLevel, percent, weekly, budgetRung: weekly?.rung ?? null }
  }

  /**
   * The effective pressure of a tick: the stricter of the window ladder and the budget ladder.
   * With `previous` (tick_gate, wake/check), what the caller leaves out carries forward; the
   * budget is recomputed against now, and a week that has reset since drops out. Without it
   * (status_tick) what is left out is unknown. `held` is the row whose rung hysteresis holds:
   * the previous tick's. Null when there is nothing to compare.
   */
  function resolvePressure(input: TickInput, previous?: Row, held: Row | undefined = previous): Pressure | null {
    const percent = input.window_used_percent
    let window: { level: PressureLevel; percent: number | null } | null = null
    if (percent !== undefined) {
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw new Refused('window_used_percent must be between 0 and 100')
      const derived = pressureFor(percent)
      if (input.pressure && input.pressure !== derived) {
        throw new Refused(`pressure ${input.pressure} contradicts ${percent}% used, which is ${derived}`)
      }
      window = { level: derived, percent }
    } else if (input.pressure) {
      window = { level: input.pressure, percent: null }
    }

    const parsedProviders = parseProviderReadings(input.provider_readings)
    const claudeWindowEntry = parsedProviders.find((entry) => entry.provider === CLAUDE_PROVIDER && entry.windowUsed !== undefined)
    if (percent !== undefined && claudeWindowEntry && claudeWindowEntry.windowUsed !== percent) {
      throw new Refused('provider_readings.claude.window_used_percent contradicts window_used_percent')
    }
    // Still validated, so a malformed figure is refused as ever; while the override is live it is then dropped.
    const sent = parseWeekly(input, parsedProviders)
    const given = weeklyBudgetIgnored() ? null : sent
    const reserve = requireReserve(input.reserve_percent)
    const carried = previous ? weeklyOf(previous) : null
    const carriedLive = carried !== null && carried.resetsAt > now() ? carried : null
    const hasStoredProviders = (selectProviderReadings.all() as Row[]).length > 0
    if (!window && !given && !carried && parsedProviders.length === 0 && !hasStoredProviders) return null

    const resolvedWindow = window ?? (previous ? { level: pressureOf(previous).windowLevel, percent: pressureOf(previous).percent } : { level: 'unknown' as const, percent: null })
    const prior = heldRungOf(held)
    const weekly = given
      ? deriveWeekly(given, reserve ?? given.reservePercent ?? DEFAULT_RESERVE_PERCENT, prior)
      : carriedLive
        ? deriveWeekly(carriedLive, reserve ?? carriedLive.reservePercent, prior)
        : null
    const multi = evaluateProviders(resolvedWindow.level, weekly, parsedProviders)
    if (multi.multiProvider && multi.rung !== null && multi.level !== null) {
      // Keep Claude's own rung/held for hysteresis; the global rung is reported separately (argus#252).
      return {
        level: multi.level,
        windowLevel: resolvedWindow.level,
        percent: resolvedWindow.percent,
        weekly,
        budgetRung: multi.rung,
        routingRung: multi.routingRung,
        routingLevel: multi.routingLevel,
      }
    }
    return {
      level: weekly ? stricter(resolvedWindow.level, weeklyLevelOf(weekly)) : resolvedWindow.level,
      windowLevel: resolvedWindow.level,
      percent: resolvedWindow.percent,
      weekly,
      budgetRung: weekly?.rung ?? null,
    }
  }

  const upsertStatus = db.prepare(`
    INSERT INTO loop_status (role, thread_id, last_tick_at, event_cursor, directives_version, needs_owner,
                             slot_cap, errors, notes, pressure, window_used_percent,
                             window_level, weekly_used_percent, weekly_resets_at, weekly_pace,
                             host_caps, reserve_percent, budget_rung, budget_held, burn_per_day, allowance_per_day, budget_ratio,
                             budget_exempt_repos, budget_ladder, budget_released, projected_week_end,
                             status_card, status_card_recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (role) DO UPDATE SET
      thread_id = excluded.thread_id, last_tick_at = excluded.last_tick_at, event_cursor = excluded.event_cursor,
      directives_version = excluded.directives_version, needs_owner = excluded.needs_owner,
      slot_cap = excluded.slot_cap, errors = excluded.errors, notes = excluded.notes, pressure = excluded.pressure,
      window_used_percent = excluded.window_used_percent, window_level = excluded.window_level,
      weekly_used_percent = excluded.weekly_used_percent, weekly_resets_at = excluded.weekly_resets_at,
      weekly_pace = excluded.weekly_pace, host_caps = excluded.host_caps, reserve_percent = excluded.reserve_percent,
      budget_rung = excluded.budget_rung, budget_held = excluded.budget_held, burn_per_day = excluded.burn_per_day,
      allowance_per_day = excluded.allowance_per_day, budget_ratio = excluded.budget_ratio,
      budget_exempt_repos = excluded.budget_exempt_repos, budget_ladder = excluded.budget_ladder,
      budget_released = excluded.budget_released, projected_week_end = excluded.projected_week_end,
      status_card = excluded.status_card, status_card_recorded_at = excluded.status_card_recorded_at`)

  interface TickValues {
    slotCap: number | null
    hostCaps: HostCaps | null
    exemptRepos: string[] | null
    errors: string[]
    notes: string[]
    pressure: Pressure
    statusCard: StoredStatusCard | null
  }

  const markTick = db.prepare(`
    UPDATE loop_status SET last_recorded_by = ?,
           last_model_tick_at = CASE WHEN ? = 'model' THEN last_tick_at ELSE last_model_tick_at END
     WHERE role = ?`)
  const insertTick = db.prepare('INSERT INTO ticks (at, role, thread_id, recorded_by) VALUES (?, ?, ?, ?)')

  function writeTick(role: TickingRole, input: TickInput, values: TickValues, recordedBy: TickRecorder = 'model') {
    const cursor = Number((selectLastEvent.get() as Row).id)
    upsertStatus.run(
      role,
      requireText(input.thread_id, 'thread_id'),
      now(),
      cursor,
      requireText(input.directives_version, 'directives_version'),
      JSON.stringify(normaliseQueue(input.needs_owner)),
      values.slotCap,
      JSON.stringify(values.errors),
      JSON.stringify(values.notes),
      values.pressure.level,
      values.pressure.percent,
      values.pressure.windowLevel,
      values.pressure.weekly?.used ?? null,
      values.pressure.weekly?.resetsAt ?? null,
      values.pressure.weekly?.pace ?? null,
      values.hostCaps === null ? null : JSON.stringify(values.hostCaps),
      values.pressure.weekly?.reservePercent ?? null,
      values.pressure.weekly?.rung ?? null,
      values.pressure.weekly ? (values.pressure.weekly.held ? 1 : 0) : null,
      values.pressure.weekly?.burnPerDay ?? null,
      values.pressure.weekly?.allowancePerDay ?? null,
      values.pressure.weekly?.ratio ?? null,
      values.exemptRepos === null ? null : JSON.stringify(values.exemptRepos),
      values.pressure.weekly ? BUDGET_LADDER : null,
      values.pressure.weekly ? 0 : null,
      values.pressure.weekly?.projectedEnd ?? null,
      values.statusCard?.payload ?? null,
      values.statusCard?.recordedAt ?? null,
    )
    // Only a figure the caller gave is a reading; one carried forward is not new information.
    const parsedProviders = parseProviderReadings(input.provider_readings)
    const claudeSent = parseWeekly(input, parsedProviders)
    if (claudeSent !== null) {
      insertReading.run(now(), claudeSent.used, claudeSent.resetsAt)
      pruneReadings.run(now() - READING_KEEP_MS)
    }
    if (parsedProviders.length > 0 || (claudeSent !== null && (selectProviderReadings.all() as Row[]).length > 0)) {
      const merged = storedProvidersMap(parsedProviders, claudeSent, now())
      for (const entry of merged.values()) {
        const touched =
          parsedProviders.some((p) => p.provider === entry.provider) ||
          (entry.provider === CLAUDE_PROVIDER && claudeSent !== null)
        if (!touched) continue
        upsertProviderReading.run(
          entry.provider,
          entry.used,
          entry.resetsAt,
          entry.windowUsed,
          entry.windowResetsAt,
          entry.recordedAt,
          entry.outUntil,
          entry.reservePercent,
          entry.probedAt,
        )
        setProviderHeadroom.run(entry.windowDays, headroomRungAt(entry, now()), entry.provider)
      }
    }
    markTick.run(recordedBy, recordedBy, role)
    insertTick.run(now(), role, input.thread_id, recordedBy)
  }

  function requireSlotCap(cap: number | undefined): number | null {
    if (cap === undefined) return null
    if (!Number.isInteger(cap) || cap < 0) throw new Refused('slot_cap must be a whole number, 0 or more')
    return cap
  }

  /** The total cap a tick passed: `total_cap`, or `slot_cap` from a caller that has not moved to the new name. */
  const totalCapOf = (input: TickInput) => requireSlotCap(input.total_cap ?? input.slot_cap)

  function requireHostCaps(caps: HostCaps | undefined): HostCaps | null {
    if (caps === undefined) return null
    const out: HostCaps = {}
    for (const [host, cap] of Object.entries(caps)) {
      requireHost(host)
      if (cap === undefined) continue
      if (!Number.isInteger(cap) || cap < 0) throw new Refused(`host_caps.${host} must be a whole number, 0 or more`)
      out[host] = cap
    }
    return out
  }

  const hostCapsOf = (row: Row | undefined): HostCaps | null =>
    row?.host_caps === null || row?.host_caps === undefined ? null : (JSON.parse(String(row.host_caps)) as HostCaps)

  function requireExemptRepos(repos: string[] | undefined): string[] | null {
    if (repos === undefined) return null
    for (const repo of repos) {
      if (!REPO_PATTERN.test(repo)) throw new Refused(`budget_exempt_repos must each be owner/repo, got "${repo}"`)
    }
    return [...new Set(repos)].sort()
  }

  const exemptReposOf = (row: Row | undefined): string[] =>
    row?.budget_exempt_repos === null || row?.budget_exempt_repos === undefined ? [] : (JSON.parse(String(row.budget_exempt_repos)) as string[])

  function asTicking(role: Role, tool: ToolName): TickingRole {
    permit(role, tool)
    return role as TickingRole
  }

  function requireTickingRole(value: string): TickingRole {
    if (value !== 'afk' && value !== 'direction') throw new Refused(`a lease belongs to afk or direction, not "${value}"`)
    return value
  }

  const holderOf = (role: TickingRole) => optionalText((selectLease.get(role) as Row | undefined)?.thread_id)

  /**
   * A tick counts only from the thread holding its role's lease. A stray tick (a retired
   * thread whose last tick was in flight, or a successor booting early) records nothing but
   * a lease conflict, which only Aquila's gate reads. Runs inside the caller's transaction.
   */
  function checkLease(role: TickingRole, threadId: string): LeaseCheck {
    const holder = holderOf(role)
    if (holder === threadId) return { holds_lease: true, lease_holder: holder }
    record('lease_conflict', role, null, threadId, { role, holder }, 'direction')
    return { holds_lease: false, lease_holder: holder }
  }

  const selectWake = db.prepare('SELECT * FROM wakes WHERE role = ? AND thread_id = ?')
  const upsertWake = db.prepare(`
    INSERT INTO wakes (role, thread_id, last_wake_at, last_reason, pending_since) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (role, thread_id) DO UPDATE SET last_wake_at = excluded.last_wake_at, last_reason = excluded.last_reason,
                                                pending_since = COALESCE(wakes.pending_since, excluded.pending_since)`)
  const clearWake = db.prepare('UPDATE wakes SET pending_since = NULL WHERE role = ? AND thread_id = ?')
  const selectLastTick = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM ticks')
  const countTicksById = db.prepare('SELECT recorded_by, COUNT(*) AS n FROM ticks WHERE role = ? AND id > ? AND id <= ? GROUP BY recorded_by')
  const countTicksByTime = db.prepare('SELECT recorded_by, COUNT(*) AS n FROM ticks WHERE role = ? AND at >= ? AND at < ? GROUP BY recorded_by')

  type TickCounts = Record<TickRecorder, number>
  interface TickTally {
    /** `total` covers the ticks up to this id. */
    lastId: number
    total: TickCounts
    /** `expired` covers the ticks recorded before this time. */
    cutoff: number
    expired: TickCounts
  }
  /**
   * The tick counts `status_read` shows, kept running per role: `ticks` only ever grows, and recounting all of it
   * cost more than the rest of the read. In memory: a restart costs one full count. Call it outside a transaction,
   * since a rollback would leave a tick counted that was never written.
   */
  const tickTallies = new Map<TickingRole, TickTally>()

  function tickCounts(of: TickingRole): { last_7_days: TickCounts; all_time: TickCounts } {
    const cutoff = now() - TICK_COUNT_WINDOW_MS
    const lastId = Number((selectLastTick.get() as Row).id)
    const known = tickTallies.get(of)
    // A clock that stepped back can put an expired tick inside the window again, so count from the start.
    const from = known !== undefined && known.cutoff <= cutoff ? known : { lastId: 0, total: { model: 0, client: 0 }, cutoff: 0, expired: { model: 0, client: 0 } }
    const plus = (counts: TickCounts, rows: Row[]): TickCounts => {
      const added = Object.fromEntries(rows.map((row) => [String(row.recorded_by), Number(row.n)]))
      return { model: counts.model + (added.model ?? 0), client: counts.client + (added.client ?? 0) }
    }
    const total = lastId === from.lastId ? from.total : plus(from.total, countTicksById.all(of, from.lastId, lastId) as Row[])
    const expired = cutoff === from.cutoff ? from.expired : plus(from.expired, countTicksByTime.all(of, from.cutoff, cutoff) as Row[])
    tickTallies.set(of, { lastId, total, cutoff, expired })
    return { last_7_days: { model: total.model - expired.model, client: total.client - expired.client }, all_time: total }
  }
  const setApprovals = db.prepare("UPDATE slots SET pending_approvals = ? WHERE issue = ? AND state = 'running'")
  const selectApprovals = db.prepare("SELECT issue, pending_approvals FROM slots WHERE state = 'running' AND pending_approvals > 0 ORDER BY issue")
  const selectRunningHostIssues = db.prepare("SELECT issue FROM slots WHERE host = ? AND state = 'running'")

  /** A model tick call (tick_gate or status_tick) answers any wake sent to that thread, lease or not. */
  const acknowledgeWake = (role: TickingRole, threadId: string) => clearWake.run(role, threadId)

  /** A wake to this thread that no model tick answered within WAKE_ACK_MS: the thread is stalled. */
  function wakeUnanswered(role: TickingRole, threadId: string): boolean {
    const row = selectWake.get(role, threadId) as Row | undefined
    return row?.pending_since != null && now() - Number(row.pending_since) >= WAKE_ACK_MS
  }

  const missedSince = (lastSeen: number) => Math.max(0, Math.floor((now() - lastSeen - graceMs) / cadenceMs))

  /**
   * argus#50: record that a role's lease holder just did owner-driven work. Its tick prompts queue behind the owner's
   * conversation, so a long turn leaves no tick for over an hour; the work itself shows it is alive. Called only
   * after the write passed its lease check, so a stray thread's write never lands here.
   */
  function touchHolder(of: TickingRole, threadId: string | null) {
    if (threadId !== null) upsertActivity.run(of, threadId, now())
  }

  /** When the lease's holder last did work, or null: only activity of the thread holding the lease now counts. */
  function holderActivityAt(of: TickingRole, threadId: string): number | null {
    const row = selectActivity.get(of) as Row | undefined
    return row && String(row.thread_id) === threadId ? Number(row.at) : null
  }

  /**
   * When a lease's holder was last seen: its last tick or work, or when it took the lease if it never ticked.
   * Work counts as seen (argus#50), a tick from a thread that is not the holder never does.
   */
  function holderSeen(of: TickingRole, lease: Row): number {
    const status = selectStatus.get(of) as Row | undefined
    const threadId = String(lease.thread_id)
    const tickAt = status && String(status.thread_id) === threadId ? Number(status.last_tick_at) : Number(lease.moved_at)
    return Math.max(tickAt, holderActivityAt(of, threadId) ?? 0)
  }

  /** Missed ticks of a lease's holder, counted from when it was last seen. */
  function holderMissed(of: TickingRole, lease: Row): { missed: number; lastSeen: number } {
    const lastSeen = holderSeen(of, lease)
    return { missed: missedSince(lastSeen), lastSeen }
  }

  /** Failover needs 2+ missed ticks (about an hour); an unanswered wake alone is only late (argus#1038). */
  const holderStalled = (of: TickingRole, lease: Row) => holderMissed(of, lease).missed >= 2

  /**
   * argus#114: a wake sent to the lease's holder after its stall began, still inside its ack window. The holder's
   * poller is back and its tick run has started, so the holder is booting, not dead (30 Nov 2026: the standby took
   * both leases 3 minutes after LGN5 booted). Null when there is no such wake: none, one from before the stall
   * (nothing answered it, the primary went quiet after), or one past WAKE_ACK_MS (a dead thread behind a live poller).
   * Only the holder's own wake counts, and a model tick ends the stall outright (it is a tick).
   */
  function holderTickStarted(of: TickingRole, lease: Row): { since: number; reason: string } | null {
    const row = selectWake.get(of, String(lease.thread_id)) as Row | undefined
    if (!row || row.pending_since == null) return null
    const since = Number(row.pending_since)
    const stallBegan = holderSeen(of, lease) + graceMs + 2 * cadenceMs
    if (since < stallBegan || now() - since >= WAKE_ACK_MS) return null
    return { since, reason: String(row.last_reason) }
  }

  /** What a standby may fail over: stalled, and not starting a tick run (argus#114). */
  const holderFailable = (of: TickingRole, lease: Row) => holderStalled(of, lease) && holderTickStarted(of, lease) === null
  /**
   * A running homelab slot the lease holder's last tick says it could not drain: an `errors` entry that starts with
   * `drain-left:` (any case) and names the slot's issue, e.g. `drain-left: deanjstone/argus#9 homelab not reachable`
   * (the charter's hand-off to the standby's drain). Nothing looser counts: a routine line that merely mentions
   * homelab or a homelab URL must not wake the standby for an empty turn (argus#57). False with no running homelab
   * slot, or when the tick is not the holder's.
   */
  const holderLeftHomelabSlots = (of: TickingRole, lease: Row): boolean => {
    const issues = (selectRunningHostIssues.all('homelab') as Row[]).map((row) => String(row.issue).toLowerCase())
    if (issues.length === 0) return false
    const status = selectStatus.get(of) as Row | undefined
    if (!status || String(status.thread_id) !== String(lease.thread_id)) return false
    const handOffs = (JSON.parse(String(status.errors)) as string[])
      .map((error) => error.trim().toLowerCase())
      .filter((error) => error.startsWith(DRAIN_LEFT_MARKER))
      .map((error) => error.slice(DRAIN_LEFT_MARKER.length))
    return handOffs.some((handOff) => issues.some((issue) => namesIssue(handOff, issue)))
  }

  /** The status row's last tick, or the holder's later work (argus#50): what liveness counts missed ticks from. */
  function lastSeenOf(of: TickingRole, row: Row): number {
    const lease = selectLease.get(of) as Row | undefined
    return lease ? Math.max(Number(row.last_tick_at), holderActivityAt(of, String(lease.thread_id)) ?? 0) : Number(row.last_tick_at)
  }

  /**
   * The liveness state status_read reports: 2+ missed ticks is stalled, 1 is late, and a wake
   * unanswered past its ack window keeps an otherwise alive thread late. The unanswered wake
   * stops client quiet ticks being recorded, so a dead thread still reaches 2 missed ticks.
   */
  function livenessState(of: TickingRole): 'never' | 'alive' | 'late' | 'stalled' {
    const row = selectStatus.get(of) as Row | undefined
    if (!row) return 'never'
    const threadId = holderOf(of) ?? String(row.thread_id)
    const missed = missedSince(lastSeenOf(of, row))
    if (missed >= 2) return 'stalled'
    return missed === 1 || wakeUnanswered(of, threadId) ? 'late' : 'alive'
  }

  /**
   * What tick_gate compares: the directives version, the needs:owner set, the pressure level
   * when given, and every event in the role's scope since its last recorded tick.
   */
  function compareTick(ticking: TickingRole, previous: Row, input: TickInput, queue: string, pressure: Pressure | null) {
    const reasons: string[] = []
    if (previous.directives_version !== input.directives_version) reasons.push('directives')
    if (previous.needs_owner !== queue) reasons.push('needs_owner')
    if (pressure && pressure.level !== previous.pressure) reasons.push('pressure')
    const events = ticking === 'afk' ? selectLoopEventsAfter : selectEventsAfter
    const changes = (events.all(Number(previous.event_cursor)) as Row[]).map(toChange)
    for (const change of changes) if (!reasons.includes(change.kind)) reasons.push(change.kind)
    return { reasons, changes }
  }

  /**
   * argus#1167: is this check's pressure level a flip that has not yet held for the dwell? Tracks what the
   * check has seen: the level it differs at, and since when. A level equal to the recorded one ends the flip.
   */
  function pressureFlipPending(key: string, previous: Row, pressure: Pressure | null): boolean {
    if (!pressure || pressure.level === previous.pressure) {
      pressureFlips.delete(key)
      return false
    }
    // Nothing held to flip back to: a first reading after `unknown` is new information, not a flap.
    if (previous.pressure === 'unknown') return false
    const seen = pressureFlips.get(key)
    if (seen?.level !== pressure.level) {
      pressureFlips.set(key, { level: pressure.level, since: now() })
      return pressureDwellMs > 0
    }
    return now() - seen.since < pressureDwellMs
  }

  /** A quiet tick carries forward whatever the caller left out. */
  function quietTickValues(previous: Row, input: TickInput, pressure: Pressure | null): TickValues {
    return {
      slotCap: input.total_cap === undefined && input.slot_cap === undefined ? (previous.slot_cap as number | null) : totalCapOf(input),
      hostCaps: input.host_caps === undefined ? hostCapsOf(previous) : requireHostCaps(input.host_caps),
      exemptRepos: input.budget_exempt_repos === undefined ? exemptReposOf(previous) : requireExemptRepos(input.budget_exempt_repos),
      errors: input.errors ?? (JSON.parse(String(previous.errors)) as string[]),
      notes: input.notes ?? (JSON.parse(String(previous.notes)) as string[]),
      pressure: pressure ?? pressureOf(previous),
      statusCard: parseStatusCard(input.status_card) ?? carriedStatusCard(previous),
    }
  }

  const selectChild = db.prepare('SELECT * FROM ledger_children WHERE thread_id = ?')
  const readIssue = options.readIssue ?? readIssueWithGh

  /**
   * argus#473: a child started on a GitHub issue closes only once that issue's verdict gate passes
   * (the config hook's rules). A child with no GitHub issue has nothing to read, so it passes. An
   * unreadable issue refuses with a retry, and the child stays open. Runs before the write lock:
   * the read may take up to the gh timeout.
   */
  function refuseIfVerdictUnsettled(threadId: string): void {
    const row = selectChild.get(threadId) as Row | undefined
    if (!row || row.issue === null || !isGithubIssueRef(String(row.issue))) return
    const issueRef = String(row.issue)
    const reading = readIssue(issueRef)
    if (!reading.ok) {
      throw new Refused(`child_close refused: cannot read ${issueRef} to check its verdict (${reading.reason}); retry child_close once the issue can be read.`)
    }
    const judgement = judgeResearchVerdict(issueRef, reading.issue)
    if (judgement.flagged) throw new Refused(judgement.line)
  }
  const selectOwner = db.prepare('SELECT * FROM ledger_owner WHERE id = 1')
  const selectPendingNotes = db.prepare('SELECT * FROM ledger_away_notes WHERE presented_at IS NULL ORDER BY id')
  const selectOpenOutage = db.prepare('SELECT * FROM ledger_outages WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1')

  function ownerPresence(): OwnerPresence {
    const row = selectOwner.get() as Row | undefined
    if (!row) return { last_turn_at: null, present: false, stepped_away: false }
    const steppedAway = Number(row.stepped_away) === 1
    const lastTurn = Number(row.last_turn_at)
    return { last_turn_at: iso(lastTurn), present: !steppedAway && now() - lastTurn < PRESENCE_MS, stepped_away: steppedAway }
  }

  /** Ledger writes are Aquila-only events: they wake Aquila's gate, never the AFK loop's. */
  const recordLedger = (kind: string, threadId: string | null, detail: Record<string, unknown> = {}) =>
    record(kind, 'direction', null, threadId, detail, 'direction')

  const slotHostOf = (issue: string) => optionalText((selectSlot.get(issue) as Row | undefined)?.host)

  function requireHost(host: string): asserts host is Host {
    if (!(HOSTS as readonly string[]).includes(host)) throw new Refused(`host must be one of ${HOSTS.join(', ')}, not "${host}"`)
  }

  /** The AFK thread hands over only the afk lease; Aquila, the lease writer, either. */
  function requireOwnLease(role: Role, value: string): TickingRole {
    const of = requireTickingRole(value)
    if (role === 'afk' && of !== 'afk') throw new Refused(`the afk role cannot hand over the ${of} lease`)
    return of
  }

  const leaseOf = (row: Row): Lease => ({
    thread_id: String(row.thread_id),
    since: iso(Number(row.moved_at)),
    primary_thread_id: optionalText(row.primary_thread_id),
    primary_host: optionalText(row.primary_host) as Host | null,
  })

  /** The lease row, refused unless it exists and from_thread_id names its holder. */
  function heldBy(of: TickingRole, from: string): Row {
    const row = selectLease.get(of) as Row | undefined
    if (!row) throw new Refused(`nobody holds the ${of} lease`)
    if (String(row.thread_id) !== from) throw new Refused(`the ${of} lease is held by ${String(row.thread_id)}, not ${from}`)
    return row
  }

  /** Moving or releasing a held lease names its holder and comes after that holder's schedule_task is gone. */
  function requireRetired(role: TickingRole, holder: string, input: { from_thread_id?: string; old_schedule_task_deleted?: boolean }) {
    if (input.from_thread_id !== holder) {
      throw new Refused(`the ${role} lease is held by ${holder}: pass it as from_thread_id to retire it`)
    }
    if (input.old_schedule_task_deleted !== true) {
      throw new Refused(`retire first: delete ${holder}'s schedule_task, then pass old_schedule_task_deleted: true`)
    }
  }

  /**
   * The slots that hold a place under the caps: every running one, and a parked or ready one whose worker still
   * waits on an approval prompt (argus-config#1688). Only this list is counted against a cap.
   */
  const selectPlaced = db.prepare("SELECT issue, host, budget_exempt, provider FROM slots WHERE state = 'running' OR holds_place = 1")

  /** The repo (owner/repo) an issue name (owner/repo#n) belongs to, or '' for a store-only ticket:<id>. */
  const repoOf = (issue: string) => {
    const at = issue.lastIndexOf('#')
    return at === -1 ? '' : issue.slice(0, at)
  }

  /**
   * How a slot stands against the caps, decided here and nowhere else. Every cap, refusal, count and shown flag reads
   * it, so they cannot disagree on which slots are exempt (argus#1033, #1171, argus#60, argus#77 were each one reader
   * with its own copy of this rule).
   *
   * - `exemptRepo`: the issue's repo is in the AFK tick's `budget_exempt_repos`. Outside the caps, one running per repo.
   * - `flagged`: started with `budget_exempt` (an efficiency:orchestrator issue). Outside the caps.
   * - `listed`: the issue is in the directives' `budget_exempt_issues`. Outside the caps. Read from
   *   the live directives, so dropping the issue from them ends it.
   * - `capped`: none of the three, so the slot counts toward the total, effective and host caps.
   * - `budgetExempt`: flagged or listed, what `slot_list` and `status_read` show as budget-exempt. All of them share
   *   one running place in all: a flagged and a listed issue never run together (argus#87).
   */
  interface Standing {
    readonly repo: string
    readonly exemptRepo: boolean
    readonly flagged: boolean
    readonly listed: boolean
    readonly capped: boolean
    readonly budgetExempt: boolean
  }

  /** The inputs every standing in one answer is read against: the tick's exempt repos and the directives' listed issues. */
  interface Exemptions {
    readonly repos: readonly string[]
    readonly issues: readonly string[]
  }

  const exemptionsNow = (status: Row | undefined = selectStatus.get('afk') as Row | undefined): Exemptions => ({
    repos: exemptReposOf(status),
    issues: listedExemptIssues(),
  })

  function standingOf(issue: string, flagged: boolean, exemptions: Exemptions): Standing {
    const repo = repoOf(issue)
    const exemptRepo = repo !== '' && exemptions.repos.some((exempt) => repoKey(exempt) === repoKey(repo))
    const listed = exemptions.issues.includes(issueKey(issue))
    return { repo, exemptRepo, flagged, listed, capped: !(exemptRepo || flagged || listed), budgetExempt: flagged || listed }
  }

  const standingOfRow = (row: Row, exemptions: Exemptions): Standing => standingOf(String(row.issue), Number(row.budget_exempt) === 1, exemptions)

  interface PlacedSlot {
    readonly issue: string
    readonly host: string
    readonly provider: string | null
    readonly standing: Standing
  }

  /** Every slot that holds a place, with its standing: the one list the caps and counts are taken from. */
  const placedSlots = (exemptions: Exemptions): PlacedSlot[] =>
    (selectPlaced.all() as Row[]).map((row) => ({
      issue: String(row.issue),
      host: String(row.host),
      provider: optionalText(row.provider),
      standing: standingOfRow(row, exemptions),
    }))

  /** Slots holding a place per host, 0 for a host with none: the capped ones, or every one with `countExempt`. */
  function placedByHost(exemptions: Exemptions, countExempt = false): Record<Host, number> {
    const counts = Object.fromEntries(HOSTS.map((host) => [host, 0])) as Record<Host, number>
    for (const slot of placedSlots(exemptions)) {
      if (!countExempt && !slot.standing.capped) continue
      if (slot.host in counts) counts[slot.host as Host] += 1
    }
    return counts
  }

  /** Slots holding a place across every host: the total the slot caps count (argus-config#481). */
  const totalPlaced = (perHost: Record<Host, number>) => HOSTS.reduce((sum, host) => sum + perHost[host], 0)

  const budgetExemptRunning = (exemptions: Exemptions = exemptionsNow()) => placedSlots(exemptions).filter((slot) => slot.standing.budgetExempt).length

  /** A slot as the tools show it: `budget_exempt` also true for an issue the directives list. */
  const toShownSlot = (row: Row, exemptions: Exemptions = exemptionsNow()): Slot => {
    const slot = toSlot(row)
    return slot.budget_exempt === standingOfRow(row, exemptions).budgetExempt ? slot : { ...slot, budget_exempt: true }
  }

  const selectSlotShape = db.prepare('SELECT issue, state, host, budget_exempt FROM slots ORDER BY issue')

  /**
   * argus-config#1357: what a `free_slot` answer rested on. A parked slot whose worker is still live holds its
   * host, which the server cannot see: it counts running slots only. So once the model has answered a `free_slot`
   * wake and started nothing, the same slot set, takeable counts and pressure level are not woken for again.
   */
  const freeSlotSignature = (takeable: number, takeableExempt: number, level: PressureLevel) =>
    JSON.stringify([takeable, takeableExempt, level, (selectSlotShape.all() as Row[]).map((row) => [row.issue, row.state, row.host, row.budget_exempt])])

  /** The signature each thread's last unanswered-by-a-start `free_slot` wake carried. In memory: a restart costs one more wake. */
  const freeSlotHeld = new Map<string, string>()

  /**
   * Whether the waking thread could start another non-exempt slot somewhere: room under the total cap and under
   * the `host_caps` entry of a host it may start on. argus-config#1366: a homelab thread starts slots only on its
   * own host, so room on the other host is no reason to wake it. argus#58: the wsl2 `afk` holder also fills free
   * homelab slots through the linked environment (charter, "Starting slots" under Cross-env control), so room on
   * any host wakes it. Only the lease holder reaches here: a standby returns earlier, and is never woken for a slot.
   */
  function slotRoom(status: Row, weekly: Weekly | null, host: Host, budgetRung: BudgetRung | null = weekly?.rung ?? null): boolean {
    const totalCap = status.slot_cap === null ? null : Number(status.slot_cap)
    const exemptions = exemptionsNow(status)
    // The poll does not know which repo the takeable work is in: while any repo is exempt, count room against the uncut total.
    const cap = exemptions.repos.length > 0 ? bonusCapOf(totalCap, weekly) : effectiveCapOf(totalCap, weekly, budgetRung)
    const perHost = placedByHost(exemptions)
    const running = totalPlaced(perHost)
    if (cap !== null && running >= cap) return false
    const hostCaps = hostCapsOf(status)
    // A wsl2 holder also fills free homelab slots (argus#58); a laptop or homelab holder starts only on its own host.
    const startHosts: readonly Host[] = host === 'wsl2' ? ['wsl2', 'homelab'] : [host]
    return startHosts.some((candidate) => hostCaps?.[candidate] === undefined || perHost[candidate] < (hostCaps[candidate] as number))
  }

  /**
   * The server-side half of the pressure ladders (#861, #871): no start at `no_new_slots` or
   * `gate_only`, none past the effective total cap, and none past the starting host's cap, from
   * the AFK loop's last recorded tick. Before any tick there is nothing to enforce.
   *
   * argus#1012, #1033: a slot in a `budget_exempt_repos` repo skips the budget ladder's cut and
   * sits outside the total, effective and host caps, both as a start and as a running slot that
   * others count. It keeps one running slot per repo and still obeys the pressure levels.
   *
   * argus#1171: a `budgetExempt` start (an efficiency:orchestrator issue) is the same outside the
   * caps and the ladder's cut, but passes no_new_slots and still stops at gate_only.
   *
   * argus#60: an issue in the directives' `budget_exempt_issues` passes no_new_slots and gate_only and sits outside
   * the caps; the pressure ladders are the only gate the server holds for it.
   *
   * argus#87: the flagged and listed starts share one running place: one budget-exempt slot of either kind runs at a time.
   *
   * argus#73: a live `lift_budget_rung` override lifts a budget rung of no_opus or no_new_slots (not gate_only):
   * the effective cap becomes the override's, and a start that names a model must name one the override allows.
   *
   * argus#270: the owner's standing entry (10 Dec 2026 19:20 AEDT) leaves slots and children on Codex, OpenCode,
   * Kiro and Antigravity outside the Claude gates. A start that names one of them is gated by that provider's own
   * rung, its readings and the directives slot cap; the global level (the worst provider still in routing,
   * argus#229), the zeroed effective cap and the override's model list bind only a Claude start.
   */
  function requireRoomForSlot(host: Host, issue: string, budgetExempt: boolean, model?: string, provider?: string, map?: string) {
    const status = selectStatus.get('afk') as Row | undefined
    const pressure = status ? pressureOf(status) : null
    const standing = standingOf(issue, budgetExempt, exemptionsNow(status))
    const { listed } = standing
    // A start with no provider is a Claude worker by default (argus#252).
    const effectiveProvider = provider ?? CLAUDE_PROVIDER
    const claudeStart = effectiveProvider === CLAUDE_PROVIDER
    if (status !== undefined && pressure !== null && claudeStart) {
      // argus#1171: an efficiency:orchestrator start goes through no_new_slots, never gate_only. argus#60: a listed issue goes through both.
      if ((pressure.level === 'gate_only' && !listed) || (pressure.level === 'no_new_slots' && !budgetExempt && !listed)) {
        throw new Refused(`pressure is ${pressure.level}: no new slot starts until it eases${liftEndedNote(pressure.weekly)}`)
      }
      // argus-config/1772: a live budget_lift_scope confines a lift that is what lets this start through to its issues and maps.
      const scope = budgetLiftScopeOfDirectives()
      if (scope !== null && budgetLiftIsLifting(status, pressure.weekly) && !inBudgetLiftScope(scope, issue, map)) {
        throw new Refused(
          `${issue} is outside the budget lift scope (budget_lift_scope: issues ${listOrNone(scope.issues)}, maps ${listOrNone(scope.maps)}): the lift starts only those`,
        )
      }
      // argus#73: while a lift_budget_rung override is what lifts the rung, only its worker models start.
      const lift = liftOf(pressure.weekly)
      if (lift !== null && model !== undefined && !budgetExempt && !listed && !lift.models.some((allowed) => model.toLowerCase().includes(allowed))) {
        throw new Refused(`the budget override allows only ${lift.models.join(', ')} workers, not ${model}`)
      }
    }
    // argus#229 / argus#252: per-provider drop-out and probe-once routing gate.
    if (!budgetExempt && !listed) {
      const windowLevel = pressure?.windowLevel ?? 'unknown'
      const rawWeekly = status ? weeklyOf(status) : null
      const { statuses } = evaluateProviders(windowLevel, rawWeekly)
      const providerStatus = statuses[effectiveProvider]
      if (providerStatus && !providerStatus.in_routing) {
        const why =
          providerStatus.out_reason === 'full_stop'
            ? 'Claude reached full stop (gate_only)'
            : providerStatus.out_reason === 'retry_after'
              ? `retry time until ${providerStatus.out_until}`
              : providerStatus.out_reason === 'low_remaining'
                ? `${Number((100 - (providerStatus.used_percent ?? 100)).toFixed(1))}% left (under ${PROVIDER_MIN_LEFT_PERCENT}%)`
                : providerStatus.out_reason === 'headroom'
                  ? `headroom ${providerStatus.headroom?.toFixed(1)} points is over +10 (${providerStatus.window_days}-day window)`
                  : providerStatus.out_reason === 'pace'
                  ? effectiveProvider === CLAUDE_PROVIDER
                    ? `weekly ladder is ${providerStatus.rung}`
                    : `pace ${providerStatus.pace?.toFixed(2)} exceeds ${PROVIDER_DROP_OUT_PACE}`
                  : `5-hour window is ${windowLevel}`
        throw new Refused(`provider ${effectiveProvider} is out of routing: ${why}`)
      }
      // argus#248: over +5 on a headroom provider, no Opus start there; its other starts continue.
      if (providerStatus && HEADROOM_PROVIDERS.has(effectiveProvider) && model !== undefined && /opus/i.test(model) && rungIndex(providerStatus.rung) >= rungIndex('no_opus')) {
        throw new Refused(`provider ${effectiveProvider} is over its headroom line (+5): no Opus starts on it`)
      }
      // argus#305: an Antigravity start is gated by its model's pool; a full pool stops only its own models' starts.
      const poolProvider = antigravityPoolOf(effectiveProvider, model)
      const poolStatus = poolProvider === null ? undefined : statuses[poolProvider]
      if (poolProvider !== null && poolStatus !== undefined && !poolStatus.in_routing) {
        throw new Refused(`pool ${poolProvider} is out of routing: ${poolStatus.out_reason ?? 'out'}, so this ${model} start is refused; the other pool still starts`)
      }
      if (poolProvider !== null && poolStatus !== undefined && rungIndex(poolStatus.rung) >= rungIndex('no_new_slots')) {
        throw new Refused(`pool ${poolProvider} is at ${poolStatus.rung}: no new ${model} starts on it until it eases`)
      }
      // argus#270: a non-Claude start is gated by that provider's own rung, never by the worst provider's.
      if (!claudeStart && providerStatus !== undefined && rungIndex(providerStatus.rung) >= rungIndex('no_new_slots')) {
        throw new Refused(`provider ${effectiveProvider} is at ${providerStatus.rung}: no new slot starts on it until it eases`)
      }
      // Decision 13: with no reading or after a reset, one small job probes a non-Claude provider before more is routed.
      if (effectiveProvider !== CLAUDE_PROVIDER && !weeklyBudgetIgnored() && (providerStatus === undefined || providerStatus.needs_probe)) {
        const runningOnProvider = placedSlots(exemptionsNow(status)).filter((slot) => slot.provider === effectiveProvider && slot.issue !== issue).length
        if (runningOnProvider >= 1) {
          throw new Refused(`provider ${effectiveProvider} needs a fresh reading before routing more work: 1 probe slot is already running`)
        }
      }
    }
    if (!status || !pressure) return
    const refusal = capRefusal(status, pressure, host, issue, standing, claudeStart)
    if (refusal !== null) throw new Refused(refusal)
  }

  /**
   * Why the caps leave no running room for `issue`, or null. The cap half of requireRoomForSlot,
   * which argus-config#1169's resume from awaiting_ci uses alone: the worker is already running
   * work, so pressure does not stop it, only the caps do.
   *
   * argus#270: the weekly rung zeroes the effective cap and the Claude allowance spends it, so that
   * figure binds a Claude start only. A start or a resume on a non-Claude provider counts against
   * the directives slot cap with the pace bonus, its own provider limits being its bound.
   */
  function capRefusal(status: Row, pressure: Pressure, host: Host, issue: string, standing: Standing, claudeStart: boolean): string | null {
    const running = placedSlots(exemptionsNow(status))
    // argus#87, argus#316: flagged and listed share the budget-exempt limit; a start waits once it is full.
    if (standing.budgetExempt) {
      const others = running.filter((slot) => slot.issue !== issue && slot.standing.budgetExempt)
      const limit = budgetExemptSlotLimit()
      return others.length < limit
        ? null
        : `${others.length} budget-exempt slots already run (${others.map((slot) => slot.issue).join(', ')}): budget_exempt_slots is ${limit}`
    }
    if (standing.exemptRepo) {
      const sameRepo = running.find((slot) => repoKey(slot.standing.repo) === repoKey(standing.repo))
      return sameRepo ? `${standing.repo} already runs a slot (${sameRepo.issue}): a budget-exempt repo keeps one running slot` : null
    }
    const capped = running.filter((slot) => slot.standing.capped)
    const totalCap = status.slot_cap === null ? null : Number(status.slot_cap)
    const cap = claudeStart
      ? effectiveCapOf(totalCap, pressure.weekly, pressure.budgetRung ?? pressure.weekly?.rung ?? null)
      : bonusCapOf(totalCap, pressure.weekly)
    if (cap !== null && capped.length >= cap) return `the effective slot cap ${cap} is reached (${capped.length} running)`
    const hostCap = hostCapsOf(status)?.[host]
    const onHost = capped.filter((slot) => slot.host === host).length
    if (hostCap !== undefined && onHost >= hostCap) return `the ${host} slot cap ${hostCap} is reached (${onHost} running there)`
    return null
  }

  /** What a slot write by a non-holder may do on its own host: wind slots down, never start one. */
  const DRAIN_TOOLS: readonly ToolName[] = ['slot_close', 'slot_park', 'slot_free']

  const unchecked = (tool: ToolName) =>
    `${tool} named no caller_thread_id, so the afk lease was not checked: pass your own thread id (a missing one will be refused in a later release)`

  /**
   * argus#882: an afk slot write counts only from the thread holding the afk lease, as a tick
   * does. Both hosts' afk MCP servers carry the same role token, so the token cannot tell the
   * WSL2 orchestrator from the homelab standby; the caller says who it is. A non-holder is
   * refused and leaves a lease_conflict event for Aquila's gate. The exception is the standby
   * drain (charter, Homelab standby): a non-holder that is not the lease's primary may close,
   * park or free a slot whose host is the host it names, never start one. The primary is
   * excluded because while a standby holds the lease it must reclaim before it writes (the
   * 26 Oct breach); an existing slot is the only thing a drain can touch.
   * Runs first in the caller's transaction. Returns a warning when the check was skipped.
   */
  function requireAfkLease(role: Role, tool: ToolName, caller: SlotCaller, issue: string | null, slotHost: string | null): string | null {
    if (role !== 'afk') return null
    const threadId = caller.caller_thread_id
    if (threadId === undefined || threadId === '') {
      if (options.requireCallerThread) throw new Refused(`${tool} must name your own thread as caller_thread_id: the afk lease is checked against it`)
      record('slot_write_unchecked', role, issue, null, { tool }, 'direction')
      touchHolder('afk', holderOf('afk'))
      return unchecked(tool)
    }
    const lease = selectLease.get('afk') as Row | undefined
    const holder = optionalText(lease?.thread_id)
    if (holder === threadId) {
      touchHolder('afk', threadId)
      return null
    }
    const primary = optionalText(lease?.primary_thread_id)
    const drains = DRAIN_TOOLS.includes(tool) && caller.host !== undefined && slotHost === caller.host && threadId !== primary
    if (drains) return null
    record('lease_conflict', role, issue, threadId, { role, holder, tool }, 'direction')
    const who = holder === null ? 'no thread holds the afk lease' : `the afk lease is held by ${holder}`
    throw new LeaseRefused(
      `${who}, not ${threadId}: ${tool} is refused. Run lease_read and route the role first. A non-holder may only close, park or free a slot on its own host, passing host.`,
    )
  }

  /** argus#54: whether a thread is the registered owner chat of either host. */
  const isOwnerThread = (threadId: string) => selectOwnerThreadById.get(threadId) !== undefined

  /**
   * argus#1042: an owner turn counts only from the thread holding the direction lease, so a
   * stray thread launched in the orchestrator's workspace (it inherits the direction token)
   * cannot record presence or take the "since you left" lines. Same shape as requireAfkLease,
   * without the standby drain: a non-holder is refused and leaves a lease_conflict event.
   * argus#54: for owner_turn alone, a thread registered by owner_thread_set (the owner chat of
   * a split tick) counts too; it is no activity of the holder, so it does not touch it.
   * Runs first in the caller's transaction. Returns a warning when the check was skipped.
   */
  function requireDirectionLease(
    role: Role,
    callerThreadId: string | undefined,
    tool: 'owner_turn' | 'directives_set' | 'owner_thread_set' | 'relay_append' | DirectionLedgerWrite = 'owner_turn',
  ): string | null {
    if (callerThreadId === undefined || callerThreadId === '') {
      // A new tool has no charter to wait for: only owner_turn, which shipped without the id, gets the grace.
      if (tool !== 'owner_turn' || options.requireCallerThread) {
        throw new Refused(`${tool} must name your own thread as caller_thread_id: the direction lease is checked against it`)
      }
      record('owner_turn_unchecked', role, null, null, { tool }, 'direction')
      touchHolder('direction', holderOf('direction'))
      return 'owner_turn named no caller_thread_id, so the direction lease was not checked: pass your own thread id (a missing one will be refused in a later release)'
    }
    const holder = holderOf('direction')
    if (holder === callerThreadId) {
      touchHolder('direction', callerThreadId)
      return null
    }
    if (tool === 'owner_turn' && isOwnerThread(callerThreadId)) return null
    record('lease_conflict', role, null, callerThreadId, { role, holder, tool }, 'direction')
    const who = holder === null ? 'no thread holds the direction lease' : `the direction lease is held by ${holder}`
    const only =
      tool === 'owner_turn'
        ? 'records an owner turn'
        : tool === 'owner_thread_set'
          ? 'registers the owner thread'
          : tool === 'relay_append'
            ? 'appends to the relay queue'
            : tool === 'directives_set'
              ? 'sets the directives'
              : 'writes to the loop ledger'
    throw new LeaseRefused(`${who}, not ${callerThreadId}: ${tool} is refused. Only the orchestrator thread ${only}.`)
  }

  /**
   * argus#70, argus#71: the registered owner chat sets the directives (#70) or registers its successor (#71)
   * itself, only within the presence window of its own owner_turn and while the owner has not stepped away (the
   * global flag, set by the latest owner_turn from any thread). It is no activity of the lease holder, so this
   * touches nothing of the holder's. `change` names what only an owner-driven turn may do, for the refusal's text.
   */
  function requireOwnerChatPresent(callerThreadId: string, change: 'directives change' | 'the owner chat changes'): void {
    const verb = change === 'directives change' ? 'sets the directives' : 'registers its successor'
    const lastTurn = (selectOwnerThreadLastTurn.get(callerThreadId) as Row | undefined)?.last_turn_at
    if (lastTurn === null || lastTurn === undefined) {
      throw new Refused(`no owner_turn is recorded from this chat (${callerThreadId}): the owner chat ${verb} only within 30 minutes of its own owner_turn. Call owner_turn on the owner's turn, then retry.`)
    }
    if (ownerPresence().stepped_away) {
      throw new Refused(`the owner stepped away: ${change} only in a turn the owner is driving. Call owner_turn on the owner's turn, then retry.`)
    }
    if (now() - Number(lastTurn) >= PRESENCE_MS) {
      throw new Refused(`the last owner_turn from this chat was ${iso(Number(lastTurn))}, over 30 minutes ago: ${change} only in a turn the owner is driving. Call owner_turn on the owner's turn, then retry.`)
    }
  }

  /**
   * argus#228: failover registration of the homelab owner chat, by the failover script when WSL2
   * cannot be reached. The script holds the direction token but no lease and no registration, and
   * the owner may be absent, so neither the holder path nor the presence check can apply. What
   * gates it instead: homelab only, a named caller, and the direction holder silent
   * FAILOVER_REGISTER_SILENCE_MS (20 min, owner decision 2) with no fresh wake outstanding for it
   * (argus#114: a poller back from an outage has started its tick run). A refusal here records no
   * event: the script polls, and a lease_conflict per poll would wake Aquila's gate for nothing.
   */
  function requireFailoverRegistration(host: string, callerThreadId: string | undefined): void {
    if (host !== 'homelab') {
      throw new Refused(`failover registration is for the homelab owner chat only: homelab is the only failover standby (the host is ${host}). The ${host} owner chat is registered by the direction holder with the owner present, as before`)
    }
    if (callerThreadId === undefined || callerThreadId === '') {
      throw new Refused(`owner_thread_set with failover must name your own thread as caller_thread_id`)
    }
    const lease = selectLease.get('direction') as Row | undefined
    if (lease === undefined) return
    const holder = String(lease.thread_id)
    const seen = holderSeen('direction', lease)
    const wakeRow = selectWake.get('direction', holder) as Row | undefined
    if (wakeRow !== undefined && wakeRow.pending_since != null) {
      const since = Number(wakeRow.pending_since)
      if (since > seen && now() - since < WAKE_ACK_MS) {
        throw new Refused(
          `${holder} has been silent since ${iso(seen)} but its tick run started ${Math.floor((now() - since) / 60_000)} min ago ` +
            `(wake "${String(wakeRow.last_reason)}" sent at ${iso(since)}, after the silence began): failover registration waits until that wake has gone unanswered for ${WAKE_ACK_MS / 60_000} min`,
        )
      }
    }
    const silentMs = now() - seen
    if (silentMs < FAILOVER_REGISTER_SILENCE_MS) {
      throw new Refused(
        `the direction lease is held by ${holder}, last seen ${iso(seen)} (${Math.floor(silentMs / 60_000)} min ago): failover registration of the homelab owner chat needs ${FAILOVER_REGISTER_SILENCE_MS / 60_000} min of silence from it`,
      )
    }
  }

  const selectDirectives = db.prepare('SELECT * FROM directives WHERE version = ?')
  const selectCurrentDirectives = db.prepare('SELECT * FROM directives ORDER BY version DESC LIMIT 1')
  const selectDirectivesHistory = db.prepare('SELECT version, set_at, set_by, source, reason FROM directives ORDER BY version DESC')
  const insertDirectives = db.prepare('INSERT INTO directives (version, record, set_at, set_by, source, reason) VALUES (?, ?, ?, ?, ?, ?)')

  const toDirectivesSummary = (row: Row): DirectivesSummary => ({
    version: Number(row.version),
    set_at: iso(Number(row.set_at)),
    set_by: optionalText(row.set_by),
    source: row.source as DirectivesSource,
    reason: String(row.reason),
  })
  const toDirectives = (row: Row): DirectivesEntry => ({ ...toDirectivesSummary(row), record: JSON.parse(String(row.record)) as Record<string, unknown> })
  const currentDirectivesVersion = () => Number((selectCurrentDirectives.get() as Row | undefined)?.version ?? 0)

  const countAwaitingCi = db.prepare("SELECT COUNT(*) AS n FROM slots WHERE state = 'awaiting_ci'")
  const awaitingCiCount = () => Number((countAwaitingCi.get() as Row).n)

  /**
   * argus-config#1169: how many slots may await CI at once, from the current directives record's
   * `awaiting_ci_cap` (0 turns the state off), else the default. Read here, not carried on a tick,
   * so setting the directives key needs no charter or tick change.
   */
  function awaitingCiCap(): number {
    const row = selectCurrentDirectives.get() as Row | undefined
    if (!row) return DEFAULT_AWAITING_CI_CAP
    const cap = (JSON.parse(String(row.record)) as Record<string, unknown>).awaiting_ci_cap
    return typeof cap === 'number' && Number.isInteger(cap) && cap >= 0 ? cap : DEFAULT_AWAITING_CI_CAP
  }

  function requireValidDirectives(record: unknown): Record<string, unknown> {
    const problems = directivesProblems(record)
    if (problems.length > 0) throw new Refused(`the directives record is invalid:\n- ${problems.join('\n- ')}`)
    return record as Record<string, unknown>
  }

  return {
    slotStart(
      role: Role,
      named: string,
      threadId: string,
      requestedHost: Host | undefined,
      callerThreadId?: string,
      budgetExempt = false,
      model?: string,
      provider?: string,
      map?: string,
      labels?: string[],
    ): SlotWrite {
      permit(role, 'slot_start')
      requireIssue(named)
      requireText(threadId, 'thread_id')
      // argus-config#481: the caller's own host is the default (mcp.ts passes `caller_host`); wsl2 only when neither is given.
      const host: Host = requestedHost ?? 'wsl2'
      requireHost(host)
      const normalizedProvider = provider === undefined ? undefined : requireProvider(provider)
      const normalizedMap = map === undefined ? undefined : requireIssue(map)
      return write(() => {
        const issue = slotName(named)
        const warning = requireAfkLease(role, 'slot_start', { caller_thread_id: callerThreadId }, issue, null)
        const existing = selectSlot.get(issue) as Row | undefined
        const at = now()
        if (existing?.state === 'awaiting_ci') throw new Refused(`${issue} awaits CI: it resumes only after Aquila resumes it (slot_resume_ci)`)
        if (existing?.state === 'merged') throw new Refused(`${issue} is merged: its PR has merged, so it waits only to be closed (slot_close)`)
        const holdRefusal = labelHoldRefusal(issue, labels, normalizedMap === undefined ? [] : [normalizedMap])
        if (holdRefusal !== null) throw new Refused(holdRefusal)
        // argus#239: the worker that holds a running slot, resumed on another provider, corrects the slot's provider.
        // It keeps its place, so no cap check runs; the event records what it was.
        if (existing?.state === 'running' && existing.thread_id === threadId && normalizedProvider !== undefined && existing.provider !== normalizedProvider) {
          db.prepare('UPDATE slots SET provider = ?, updated_at = ? WHERE issue = ?').run(normalizedProvider, at, issue)
          record('slot_provider_set', role, issue, threadId, { provider: normalizedProvider, was: existing.provider ?? null })
          return withWarning(toShownSlot(selectSlot.get(issue) as Row), warning)
        }
        // argus-config#1688: a ready slot that kept its place goes back to running with the same worker, no cap check.
        const keepsPlace = existing?.state === 'ready' && Number(existing.holds_place) === 1 && existing.thread_id === threadId
        if (existing?.state !== 'running' && !keepsPlace) requireRoomForSlot(host, issue, budgetExempt, model, normalizedProvider, normalizedMap)
        if (existing) {
          if (existing.state === 'parked') throw new Refused(`${issue} is parked: it resumes only after Aquila un-parks it`)
          if (existing.state === 'running') {
            throw new Refused(`${issue} already holds a running slot (thread ${String(existing.thread_id)})`)
          }
          db.prepare(
            `UPDATE slots SET thread_id = ?, state = 'running', host = ?, started_at = ?, updated_at = ?, note = NULL,
                    budget_exempt = ?, provider = ?, pending_approvals = 0, holds_place = 0, report_outcome = NULL, report_note = NULL, report_pr = NULL, reported_at = NULL,
                    merge_on_green = 0, ci_ref = NULL
              WHERE issue = ?`,
          ).run(threadId, host, at, at, budgetExempt ? 1 : 0, normalizedProvider ?? null, issue)
        } else {
          db.prepare(
            "INSERT INTO slots (issue, thread_id, state, host, started_at, updated_at, budget_exempt, provider) VALUES (?, ?, 'running', ?, ?, ?, ?, ?)",
          ).run(issue, threadId, host, at, at, budgetExempt ? 1 : 0, normalizedProvider ?? null)
        }
        const detail: Record<string, unknown> = {}
        if (budgetExempt) detail.budget_exempt = true
        if (normalizedProvider !== undefined) detail.provider = normalizedProvider
        // argus#237: the start is the reading for a provider that publishes no quota figure.
        if (normalizedProvider !== undefined) recordStartProbe(normalizedProvider, at)
        record('slot_started', role, issue, threadId, Object.keys(detail).length > 0 ? detail : undefined)
        return withWarning(toShownSlot(selectSlot.get(issue) as Row), warning)
      })
    },

    /**
     * argus#416: a slot whose worker still waits on a live approval prompt cannot be parked. The worker is resident and
     * resumes the moment the owner answers, so a parked slot would drop out of the caps while it still runs. The prompt
     * is live when a tick reported `pending_approvals` above 0 for the slot, or the parking call passes one; park after
     * the interrupt, once a tick reports 0. `pendingApprovals` is the count the parking tick read itself. An explicit 0
     * overrides a stored count that is stale after an interrupt; an omitted count leaves the stored count in force (argus#422).
     */
    slotPark(role: Role, named: string, note?: string, caller: SlotCaller = {}, pendingApprovals?: number): SlotWrite {
      permit(role, 'slot_park')
      if (pendingApprovals !== undefined && (!Number.isInteger(pendingApprovals) || pendingApprovals < 0)) {
        throw new Refused('pending_approvals must be a whole number, 0 or more')
      }
      return write(() => {
        const issue = slotName(named)
        const warning = requireAfkLease(role, 'slot_park', caller, issue, slotHostOf(issue))
        const row = slotOrRefuse(issue)
        requireState(row, 'running', 'park')
        const explicitCountLive = pendingApprovals !== undefined && pendingApprovals > 0
        const storedCountStale = pendingApprovals === undefined && Number(row.pending_approvals) > 0
        if (explicitCountLive || storedCountStale) {
          throw new Refused(
            `the approval prompt is still live for ${issue}: interrupt its thread, then park with pending_approvals: 0 once the interrupt has cleared it (argus#416, argus#422)`,
          )
        }
        db.prepare("UPDATE slots SET state = 'parked', note = ?, pending_approvals = 0, holds_place = 0, updated_at = ? WHERE issue = ?").run(note ?? null, now(), issue)
        record('slot_parked', role, issue, String(row.thread_id), { note: note ?? null })
        return withWarning(toShownSlot(selectSlot.get(issue) as Row), warning)
      })
    },

    slotUnpark(role: Role, named: string, note?: string, callerThreadId?: string): Slot {
      permit(role, 'slot_unpark')
      return write(() => {
        requireDirectionLease(role, callerThreadId, 'slot_unpark')
        const issue = slotName(named)
        const row = slotOrRefuse(issue)
        requireState(row, 'parked', 'un-park')
        db.prepare("UPDATE slots SET state = 'ready', note = ?, updated_at = ? WHERE issue = ?").run(note ?? null, now(), issue)
        record('slot_unparked', role, issue, String(row.thread_id), { note: note ?? null })
        touchHolder('direction', holderOf('direction'))
        return toShownSlot(selectSlot.get(issue) as Row)
      })
    },

    slotReport(
      role: Role,
      given: { issue: string; thread_id: string; outcome: ReportOutcome; note?: string; pr?: string },
    ): Slot {
      permit(role, 'slot_report')
      return write(() => {
        const input = { ...given, issue: slotName(given.issue) }
        const row = slotOrRefuse(input.issue)
        requireState(row, 'running', 'report on')
        if (row.thread_id !== input.thread_id) {
          throw new Refused(`${input.issue} is held by thread ${String(row.thread_id)}, not ${input.thread_id}`)
        }
        db.prepare(
          'UPDATE slots SET report_outcome = ?, report_note = ?, report_pr = ?, reported_at = ?, updated_at = ? WHERE issue = ?',
        ).run(input.outcome, input.note ?? null, input.pr ?? null, now(), now(), input.issue)
        record('slot_reported', role, input.issue, input.thread_id, { outcome: input.outcome })
        return toShownSlot(selectSlot.get(input.issue) as Row)
      })
    },

    /**
     * argus-config#1169: the worker's PR is open and its checks have started, so it gives up its
     * slot's place under the caps and ends its turn. Refused past the awaiting cap: the worker
     * then keeps its running slot and waits as it did before.
     */
    slotAwaitCi(
      role: Role,
      given: { issue: string; thread_id: string; ref: string; refs?: string[]; note?: string; merge_on_green?: boolean },
    ): Slot {
      permit(role, 'slot_await_ci')
      const earlierRefs = given.refs ?? []
      for (const ref of [...earlierRefs, given.ref]) {
        if (!CI_REF_PATTERN.test(ref)) throw new Refused(
          'ref must be the PR URL (https://github.com/owner/repo/pull/N), the pushed commit SHA, or owner/repo@<40-hex sha> for a push in another repo',
        )
      }
      return write(() => {
        const input = { ...given, issue: slotName(given.issue) }
        const handOver = input.merge_on_green === true
        if (handOver && !PR_URL_PATTERN.test(input.ref)) throw new Refused('merge_on_green needs the PR URL (https://github.com/owner/repo/pull/N) as ref')
        if (handOver && earlierRefs.length > 0) throw new Refused('merge_on_green hands over one PR: pass only the PR as ref, not refs')
        const allRefs = [...new Set([...earlierRefs, input.ref])]
        const row = slotOrRefuse(input.issue)
        requireState(row, 'running', 'await CI on')
        if (row.thread_id !== input.thread_id) {
          throw new Refused(`${input.issue} is held by thread ${String(row.thread_id)}, not ${input.thread_id}`)
        }
        // A handed-over slot shares the awaiting_ci cap: past it, the hand-over is refused and the worker keeps
        // its running slot, the same fallback as a plain await.
        const waiting = awaitingCiCount()
        const cap = awaitingCiCap()
        if (waiting >= cap) throw new Refused(`${waiting} slots already await CI (cap ${cap}): keep your slot and wait for the checks`)
        db.prepare(
          "UPDATE slots SET state = 'awaiting_ci', ci_ref = ?, ci_refs = ?, note = ?, pending_approvals = 0, merge_on_green = ?, updated_at = ? WHERE issue = ?",
        ).run(input.ref, JSON.stringify(allRefs), input.note ?? null, handOver ? 1 : 0, now(), input.issue)
        if (handOver) {
          db.prepare('UPDATE slots SET report_outcome = ?, report_note = ?, report_pr = ?, reported_at = ? WHERE issue = ?').run(
            'complete',
            input.note ?? null,
            input.ref,
            now(),
            input.issue,
          )
        }
        record(handOver ? 'slot_handed_over' : 'slot_awaiting_ci', role, input.issue, input.thread_id, { ref: input.ref, refs: allRefs })
        return toShownSlot(selectSlot.get(input.issue) as Row)
      })
    },

    /**
     * Merge on green: Aquila's move once a handed-over slot's PR has merged. The slot leaves awaiting_ci,
     * holds no place under any cap, and waits only to be verified and closed (slot_close).
     */
    slotMerged(role: Role, named: string, note?: string): Slot {
      permit(role, 'slot_merged')
      return write(() => {
        const issue = slotName(named)
        const row = slotOrRefuse(issue)
        requireState(row, 'awaiting_ci', 'mark merged on')
        if (Number(row.merge_on_green) !== 1) {
          throw new Refused(`${issue} did not hand over merge on green: move it with slot_resume_ci`)
        }
        db.prepare("UPDATE slots SET state = 'merged', note = ?, updated_at = ? WHERE issue = ?").run(note ?? null, now(), issue)
        record('slot_merged', role, issue, String(row.thread_id), { note: note ?? null })
        touchHolder('direction', holderOf('direction'))
        return toShownSlot(selectSlot.get(issue) as Row)
      })
    },

    /**
     * argus-config#1169: Aquila's move when an awaiting slot's checks finish, green or red. The slot
     * counts against the caps again: running if they have room, else ready, where it waits for a
     * free slot like an un-parked one. Pressure does not stop it, the worker is already mid-task.
     *
     * argus/37: with `reportOnly` a green slot has nothing left to build, only a Resolution to
     * post and a report to make, so it skips the total, effective and host caps and always goes
     * to running. Only a note that says "checks green" may ask for it; a red resume does real
     * work and stays capped.
     */
    slotResumeCi(role: Role, named: string, note?: string, reportOnly = false, labels?: string[]): { slot: Slot; resumed: boolean; reason?: string } {
      permit(role, 'slot_resume_ci')
      if (reportOnly && !GREEN_NOTE_PATTERN.test(note ?? '')) {
        throw new Refused('report_only skips the slot caps, so it needs note to say "checks green"; a red resume stays capped')
      }
      return write(() => {
        const issue = slotName(named)
        const row = slotOrRefuse(issue)
        requireState(row, 'awaiting_ci', 'resume')
        const holdRefusal = labelHoldRefusal(issue, labels, [])
        if (holdRefusal !== null) throw new Refused(holdRefusal)
        const status = selectStatus.get('afk') as Row | undefined
        const refusal =
          status && !reportOnly
            ? capRefusal(
                status,
                pressureOf(status),
                String(row.host) as Host,
                issue,
                standingOfRow(row, exemptionsNow(status)),
                String(row.provider ?? CLAUDE_PROVIDER) === CLAUDE_PROVIDER,
              )
            : null
        const state = refusal === null ? 'running' : 'ready'
        // A red resume of a handed-over slot clears the flag: the worker fixes the PR and hands over again.
        // The report a hand-over recorded goes with it: the worker must report again, and a report left on a running slot
        // would hide it from ci-watch's worker_idle check.
        db.prepare(
          `UPDATE slots SET state = ?, ci_ref = NULL, ci_refs = NULL, note = ?, updated_at = ?,
                  report_outcome = CASE WHEN merge_on_green = 1 THEN NULL ELSE report_outcome END,
                  report_note    = CASE WHEN merge_on_green = 1 THEN NULL ELSE report_note END,
                  report_pr      = CASE WHEN merge_on_green = 1 THEN NULL ELSE report_pr END,
                  reported_at    = CASE WHEN merge_on_green = 1 THEN NULL ELSE reported_at END,
                  merge_on_green = 0
            WHERE issue = ?`,
        ).run(state, note ?? null, now(), issue)
        record(refusal === null ? 'slot_resumed' : 'slot_resume_deferred', role, issue, String(row.thread_id), {
          note: note ?? null,
          ...(reportOnly ? { report_only: true } : {}),
          ...(refusal === null ? {} : { reason: refusal }),
        })
        touchHolder('direction', holderOf('direction'))
        const slot = toShownSlot(selectSlot.get(issue) as Row)
        return refusal === null ? { slot, resumed: true } : { slot, resumed: false, reason: refusal }
      })
    },

    slotClose(role: Role, named: string, verified: string, caller: SlotCaller = {}): { slot: ClosedSlot; warning?: string } {
      permit(role, 'slot_close')
      if (!verified.startsWith('Verified:')) throw new Refused('verified must be the closeout\'s "Verified:" line, with its evidence')
      return write(() => {
        const issue = slotName(named)
        const warning = requireAfkLease(role, 'slot_close', caller, issue, slotHostOf(issue))
        const row = slotOrRefuse(issue)
        if (row.state !== 'running' && row.state !== 'ready' && row.state !== 'merged') {
          throw new Refused(`cannot close ${String(row.issue)}: it is ${String(row.state)}, not running, ready or merged`)
        }
        deleteSlot.run(issue)
        record('slot_closed', role, issue, String(row.thread_id), { verified })
        const { state: previous_state, ...last } = toShownSlot(row)
        const closed: ClosedSlot = { ...last, state: 'closed', previous_state, verified, closed_at: iso(now()) }
        return withEndedWarning(closed, warning)
      })
    },

    slotFree(role: Role, named: string, reason: string, caller: SlotCaller = {}): { slot: FreedSlot; warning?: string } {
      permit(role, 'slot_free')
      requireText(reason, 'reason')
      return write(() => {
        const issue = slotName(named)
        const warning = requireAfkLease(role, 'slot_free', caller, issue, slotHostOf(issue))
        const row = slotOrRefuse(issue)
        deleteSlot.run(issue)
        record('slot_freed', role, issue, String(row.thread_id), { reason, state: row.state })
        const { state: previous_state, ...last } = toShownSlot(row)
        const freed: FreedSlot = { ...last, state: 'freed', previous_state, reason, freed_at: iso(now()) }
        return withEndedWarning(freed, warning)
      })
    },

    slotList(role: Role, state?: SlotState): Slot[] {
      permit(role, 'slot_list')
      const exemptions = exemptionsNow()
      const slots = (selectSlots.all() as Row[]).map((row) => toShownSlot(row, exemptions))
      return state ? slots.filter((slot) => slot.state === state) : slots
    },

    /**
     * Rebuild-from-GitHub: set the slots against the world the caller observed (GitHub's
     * assignee and needs:owner mirror, and the T3 thread list). Compare-only unless `apply`:
     * a compare writes nothing at all, so the cut gate can check the seed before the lease
     * moves. Aquila may apply only while no AFK thread holds its lease (seeding at the cut);
     * with the loop running, the AFK thread reconciles its own slots.
     */
    slotRebuild(role: Role, world: World, apply = false, host?: Host, callerThreadId?: string): RebuildPlan & { applied: boolean; agrees: boolean; warning?: string } {
      permit(role, 'slot_rebuild')
      if (host !== undefined) requireHost(host)
      for (const issue of world.issues) {
        requireIssue(issue.issue)
        if (issue.claimed_by !== undefined) requireText(issue.claimed_by, 'claimed_by')
      }
      for (const thread of world.threads) {
        requireText(thread.thread_id, 'thread_id')
        if (thread.issue !== undefined) requireIssue(thread.issue)
      }
      const planFor = () => {
        const rows = selectSlots.all() as Row[]
        const observed: World = {
          issues: world.issues.map((issue) => ({ ...issue, issue: slotName(issue.issue) })),
          threads: world.threads.map((thread) => (thread.issue === undefined ? thread : { ...thread, issue: slotName(thread.issue) })),
        }
        // A host sees only its own T3 threads, so it reconciles only its own slots: the other
        // host's slots and their issues stay out of the plan entirely.
        const foreign = new Set(host === undefined ? [] : rows.filter((row) => row.host !== host).map((row) => String(row.issue)))
        const current = rows
          .filter((row) => !foreign.has(String(row.issue)))
          .map((row) => ({
            issue: String(row.issue),
            state: row.state as SlotState,
            thread_id: String(row.thread_id),
            merge_on_green: Number(row.merge_on_green) === 1,
          }))
        return planRebuild(current, { ...observed, issues: observed.issues.filter((issue) => !foreign.has(issue.issue)) })
      }
      if (!apply) {
        const plan = planFor()
        return { applied: false, agrees: plan.changes.length === 0, ...plan }
      }
      return write(() => {
        const warning = requireAfkLease(role, 'slot_rebuild', { caller_thread_id: callerThreadId }, null, null)
        if (role === 'direction') {
          const holder = holderOf('afk')
          if (holder !== null) throw new Refused(`the afk lease is held by ${holder}: that thread writes slots, so run the rebuild compare-only`)
        }
        const plan = planFor()
        const at = now()
        for (const change of plan.changes) {
          if (change.action === 'remove') {
            deleteSlot.run(change.issue)
          } else if (change.action === 'add' && change.to) {
            db.prepare('INSERT INTO slots (issue, thread_id, state, host, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
              change.issue,
              change.to.thread_id,
              change.to.state,
              host ?? 'wsl2',
              at,
              at,
            )
          } else if (change.to && change.from?.thread_id !== change.to.thread_id) {
            // A different worker: a fresh start, and the old worker's report no longer applies.
            db.prepare(
              `UPDATE slots SET thread_id = ?, state = ?, started_at = ?, updated_at = ?, pending_approvals = 0, holds_place = 0,
                      merge_on_green = 0, report_outcome = NULL, report_note = NULL, report_pr = NULL, reported_at = NULL
                WHERE issue = ?`,
            ).run(change.to.thread_id, change.to.state, at, at, change.issue)
          } else if (change.to) {
            db.prepare(
              `UPDATE slots SET state = ?, updated_at = ?, pending_approvals = CASE WHEN ? = 'running' THEN pending_approvals ELSE 0 END,
                      holds_place = CASE WHEN ? IN ('parked', 'ready') THEN holds_place ELSE 0 END
                WHERE issue = ?`,
            ).run(change.to.state, at, change.to.state, change.to.state, change.issue)
          }
          record('slot_rebuilt', role, change.issue, (change.to ?? change.from)?.thread_id ?? null, {
            action: change.action,
            from: change.from,
            to: change.to,
          })
        }
        return { applied: true, agrees: plan.changes.length === 0, ...plan, ...(warning === null ? {} : { warning }) }
      })
    },

    /**
     * A full tick's closing write: a snapshot of what the tick saw. Omitted fields are recorded
     * as unknown. Records nothing unless the caller holds its role's lease.
     */
    statusTick(role: Role, input: StatusTickInput): LeaseCheck & { recorded: boolean } {
      const ticking = asTicking(role, 'status_tick')
      requireText(input.thread_id, 'thread_id')
      const pressure = resolvePressure(input, undefined, selectStatus.get(ticking) as Row | undefined) ?? { level: 'unknown' as const, windowLevel: 'unknown' as const, percent: null, weekly: null }
      const slotCap = totalCapOf(input)
      const hostCaps = requireHostCaps(input.host_caps)
      const exemptRepos = requireExemptRepos(input.budget_exempt_repos)
      const approvals = requireApprovalCounts(input.pending_approvals ?? {})
      const parsedCard = parseStatusCard(input.status_card)
      return write(() => {
        acknowledgeWake(ticking, input.thread_id)
        const lease = checkLease(ticking, input.thread_id)
        if (!lease.holds_lease) return { recorded: false, ...lease }
        const statusCard = parsedCard ?? carriedStatusCard(selectStatus.get(ticking) as Row | undefined)
        writeTick(ticking, input, { slotCap, hostCaps, exemptRepos, errors: input.errors ?? [], notes: input.notes ?? [], pressure, statusCard })
        // A slot freed or parked since the tick read its worker has nothing left to count: skipped, not an error.
        for (const [issue, count] of approvals) setApprovals.run(count, slotName(issue))
        return { recorded: true, ...lease }
      })
    },

    /**
     * The quiet-tick gate: has anything changed since this role's last recorded tick? A quiet
     * tick is recorded here, carrying forward whatever the caller omitted, so the whole quiet
     * tick is this call plus re-arming. A changed tick records nothing: the full checklist
     * ends with status_tick, which moves the cursor past the changes it handled.
     */
    tickGate(role: Role, input: TickInput): GateResult {
      const ticking = asTicking(role, 'tick_gate')
      requireText(input.thread_id, 'thread_id')
      requireText(input.directives_version, 'directives_version')
      resolvePressure(input)
      requireExemptRepos(input.budget_exempt_repos)
      parseStatusCard(input.status_card)
      const queue = JSON.stringify(normaliseQueue(input.needs_owner))
      return write(() => {
        acknowledgeWake(ticking, input.thread_id)
        const lease = checkLease(ticking, input.thread_id)
        if (!lease.holds_lease) return { changed: false, reasons: [], changes: [], recorded: false, since: null, ...lease }

        const previous = selectStatus.get(ticking) as Row | undefined
        if (!previous) return { changed: true, reasons: ['first_tick'], changes: [], recorded: false, since: null, ...lease }

        const pressure = resolvePressure(input, previous)
        const { reasons, changes } = compareTick(ticking, previous, input, queue, pressure)
        const since = iso(Number(previous.last_tick_at))
        if (reasons.length > 0) return { changed: true, reasons, changes, recorded: false, since, ...lease }

        writeTick(ticking, input, quietTickValues(previous, input, pressure))
        return { changed: false, reasons, changes, recorded: true, since, ...lease }
      })
    },

    /**
     * POST /events/promoted (argus#1118): ops-hub reports that it moved a repo's `deploy` branch.
     * Idempotent on repo + to_sha: a repeat (the Approve path and the webhook both report the same
     * push) records nothing. The event is Aquila's alone, so it wakes the direction gate and never the AFK loop's.
     */
    recordPromoted(input: PromotedInput): { recorded: boolean } {
      return write(() => {
        const inserted = insertPromotion.run(input.repo, input.to_sha, input.from_sha, input.at, input.source)
        if (Number(inserted.changes) === 0) return { recorded: false }
        record('promoted', 'direction', null, null, { repo: input.repo, from_sha: input.from_sha, to_sha: input.to_sha, at: input.at, source: input.source }, 'direction')
        return { recorded: true }
      })
    },

    /**
     * POST /wake/request (argus#1189): ops-hub asks for an Aquila wake for a named issue. Records a
     * `wake_requested` event on the direction gate, which POST /wake/check answers on its next poll and the
     * model tick that follows acknowledges. It writes no slot, lease or directive: a wake only starts a
     * tick, and the tick's own gates (slot cap, budget rungs, load) decide whether anything starts.
     * Every answer names the budget rung (argus#47), which the hub's bearer cannot read elsewhere.
     * Rate-limited from the events themselves, so a restart does not reset it.
     */
    recordWakeRequest(issue: string): WakeRequestResult {
      requireIssue(issue)
      return write((): WakeRequestResult => {
        // The AFK loop's last tick, the row requireRoomForSlot enforces: a read, so the route still writes nothing but the event.
        const afkStatus = selectStatus.get('afk') as Row | undefined
        const weekly = afkStatus ? weeklyOf(afkStatus) : null
        const budget: WakeBudget = { budget_rung: weekly?.rung ?? null, budget_rung_held: weekly?.held ?? false }
        if (selectWakeRequestPending.get(issue) !== undefined) return { recorded: false, reason: 'pending', ...budget }
        const retryAfter = (untilMs: number): WakeRequestResult => ({
          rate_limited: true,
          retry_after_seconds: Math.max(1, Math.ceil((untilMs - now()) / 1000)),
          ...budget,
        })
        const last = Number((selectWakeRequestLast.get(issue) as Row).at ?? 0)
        if (last > 0 && now() - last < WAKE_REQUEST_COOLDOWN_MS) return retryAfter(last + WAKE_REQUEST_COOLDOWN_MS)
        const recent = (selectWakeRequestsSince.all(now() - WAKE_REQUEST_WINDOW_MS) as Row[]).map((row) => Number(row.at))
        if (recent.length >= WAKE_REQUEST_HOURLY_CAP) return retryAfter(recent[recent.length - WAKE_REQUEST_HOURLY_CAP]! + WAKE_REQUEST_WINDOW_MS)
        record('wake_requested', 'direction', issue, null, {}, 'direction')
        return { recorded: true, ...budget }
      })
    },

    /**
     * POST /wake/check (argus#831): does this tick need a model turn? The loop-wake client posts
     * the gate inputs it gathered without a model. A quiet tick on the primary is recorded here,
     * marked as recorded by the client; any wake must be answered by a model tick within
     * WAKE_ACK_MS, or the thread is stalled, so client-recorded quiet ticks never hide a dead
     * thread. Writes no event: polling never wakes the other role's gate.
     */
    wakeCheck(role: Role, input: WakeCheckInput): WakeResult {
      permit(role, 'wake_check')
      const of = requireTickingRole(input.role)
      if (of !== role) throw new Refused(`a ${role} token cannot check the ${of} role`)
      requireHost(input.host)
      requireText(input.thread_id, 'thread_id')
      requireText(input.directives_version, 'directives_version')
      const queue = JSON.stringify(normaliseQueue(input.needs_owner))
      resolvePressure(input)
      parseStatusCard(input.status_card)
      if (of === 'afk' && input.takeable === undefined) throw new Refused('an afk check must pass takeable')
      if (input.takeable !== undefined && (!Number.isInteger(input.takeable) || input.takeable < 0)) {
        throw new Refused('takeable must be a whole number, 0 or more')
      }
      if (input.takeable_exempt !== undefined && (!Number.isInteger(input.takeable_exempt) || input.takeable_exempt < 0)) {
        throw new Refused('takeable_exempt must be a whole number, 0 or more')
      }

      return write((): WakeResult => {
        const quiet = (reason: string): WakeResult => ({ wake: false, reason, recorded: false })
        const wake = (reason: string): WakeResult => {
          upsertWake.run(of, input.thread_id, now(), reason, now())
          return { wake: true, reason, recorded: false }
        }
        const sinceLastWake = () => {
          const row = selectWake.get(of, input.thread_id) as Row | undefined
          return row ? now() - Number(row.last_wake_at) : Number.POSITIVE_INFINITY
        }

        const lease = selectLease.get(of) as Row | undefined
        if (!lease) return quiet('no_lease')
        const holder = String(lease.thread_id)

        // A homelab thread that is the lease's primary follows the primary's path below (argus#1046).
        if (input.host === 'homelab' && input.thread_id !== optionalText(lease.primary_thread_id)) {
          // A standby: its ticks matter only while the primary is down, or while its own workers drain.
          if (holder === input.thread_id) return sinceLastWake() >= cadenceMs ? wake('standby_cadence') : quiet('standby_waiting')
          if (holderFailable(of, lease)) return wake('failover')
          if (holderStalled(of, lease)) return quiet('primary_starting')
          // Only a running worker has a report to settle; a parked slot waits on the owner, a ready one on the lease holder.
          // And only when the holder could not drain it itself: a live WSL2 holder drains homelab slots directly (charter,
          // Cross-env control), so waking the standby for them is an empty model turn (argus#57).
          if (of === 'afk' && sinceLastWake() >= cadenceMs && holderLeftHomelabSlots(of, lease)) return wake('drain')
          return quiet('primary_alive')
        }

        if (holder !== input.thread_id) return input.thread_id === optionalText(lease.primary_thread_id) ? wake('reclaim') : quiet('not_holder')

        const previous = selectStatus.get(of) as Row | undefined
        if (!previous) return wake('first_tick')
        // argus#1189: ops-hub asked for a wake. Answered until a model tick passes the request, then it is spent.
        if (of === 'direction') {
          const requested = [...new Set((selectWakeRequestsAfter.all(Number(previous.event_cursor)) as Row[]).map((row) => String(row.issue)))]
          if (requested.length > 0) return wake(`wake_requested:${requested.join(',')}`)
        }
        // argus-config#1351: a `promoted` event is recorded and reaches tick_gate, but wakes nothing here. tick-prep wakes
        // Aquila (`promoted_followup`) only when the flagged issue has an owner step waiting.
        const pressure = resolvePressure(input, previous)
        const flipPending = pressureFlipPending(`${of}:${input.thread_id}`, previous, pressure)
        /** argus#265: a routine wake, or one the client settled in script (cleared, and recorded as its quiet tick). */
        const answer = (reason: string): WakeResult => {
          if (input.settled_in_script !== true) return wake(reason)
          acknowledgeWake(of, input.thread_id)
          writeTick(of, input, quietTickValues(previous, input, flipPending ? null : pressure), 'client')
          return { wake: false, reason: `settled:${reason}`, recorded: true }
        }
        const reasons = compareTick(of, previous, input, queue, pressure).reasons.filter(
          (reason) => !isWakeNoise(reason) && !(reason === 'pressure' && flipPending),
        )
        if (reasons.length > 0) return answer(`changed:${reasons.join(',')}`)

        if (of === 'direction') {
          const outageOpen = selectOpenOutage.get() !== undefined
          const afkStalled = livenessState('afk') === 'stalled'
          if (afkStalled !== outageOpen) return answer(afkStalled ? 'outage_opened' : 'outage_closed')
        } else {
          // A worker blocked on an approval prompt reads as idle: wake the AFK thread to park it, whatever the pressure.
          if (selectApprovals.all().length > 0) return answer('pending_approvals')
          // A flip still inside its dwell counts only when it is the stricter level: an improvement that may flip back starts nothing.
          const held = previous.pressure as PressureLevel
          const level = flipPending && pressure ? (PRESSURE_LEVELS.indexOf(pressure.level) > PRESSURE_LEVELS.indexOf(held) ? pressure.level : held) : (pressure?.level ?? held)
          // argus#1167: with the host's gates closed the thread could not start a slot, so a free one is no reason to wake.
          const hostAllowsStart = input.host_gates_ok !== false
          // argus#477: a reported level floored by Claude's low_remaining rung still lets another in-routing provider start.
          // An improvement still inside its dwell keeps the held stricter level.
          const dwellHolds = flipPending && pressure !== undefined && pressure !== null && level !== pressure.level
          const routingLevel = dwellHolds ? level : (pressure?.routingLevel ?? level)
          const startsSlots = routingLevel !== 'no_new_slots' && routingLevel !== 'gate_only'
          const takeable = input.takeable ?? 0
          const takeableExempt = input.takeable_exempt ?? 0
          const freeSlotKey = `${of}:${input.thread_id}`
          const effectivePressure = pressure ?? pressureOf(previous)
          const roomRung = effectivePressure.routingRung ?? effectivePressure.budgetRung ?? effectivePressure.weekly?.rung ?? null
          const wantsSlot =
            hostAllowsStart &&
            ((startsSlots && takeable > 0 && slotRoom(previous, effectivePressure.weekly, input.host, roomRung)) ||
              // argus#1171, argus#316: at no_new_slots only an efficiency:orchestrator start is allowed, and only up to budget_exempt_slots run at a time.
              (level === 'no_new_slots' && takeableExempt > 0 && budgetExemptRunning() < budgetExemptSlotLimit()))
          if (wantsSlot) {
            const signature = freeSlotSignature(takeable, takeableExempt, level)
            const answered = (selectWake.get(of, input.thread_id) as Row | undefined)?.pending_since == null
            if (!(answered && freeSlotHeld.get(freeSlotKey) === signature)) {
              freeSlotHeld.set(freeSlotKey, signature)
              return answer('free_slot')
            }
          } else {
            freeSlotHeld.delete(freeSlotKey)
          }
        }

        const lastModelTick = previous.last_model_tick_at === null ? null : Number(previous.last_model_tick_at)
        if (lastModelTick === null || now() - lastModelTick >= HEARTBEAT_MS) return wake('heartbeat')
        if ((selectWake.get(of, input.thread_id) as Row | undefined)?.pending_since != null) return answer('unanswered')

        // A flip inside its dwell is not recorded: the tick keeps the held level, so a flip back is no flip.
        writeTick(of, input, quietTickValues(previous, input, flipPending ? null : pressure), 'client')
        return { wake: false, reason: 'quiet', recorded: true }
      })
    },

    leaseRead(role: Role): { leases: Record<TickingRole, Lease | null>; owner_threads?: Record<Host, string | null> } {
      permit(role, 'lease_read')
      const read = (of: TickingRole): Lease | null => {
        const row = selectLease.get(of) as Row | undefined
        return row ? leaseOf(row) : null
      }
      const ownerThreads: Record<Host, string | null> = { wsl2: null, homelab: null, laptop: null }
      const registered = selectOwnerThreads.all() as Row[]
      for (const row of registered) ownerThreads[String(row.host) as Host] = String(row.thread_id)
      // Shown only once one is registered (argus#54), so the result is what it was before for a db that has none.
      const leases = { afk: read('afk'), direction: read('direction') }
      return registered.length === 0 ? { leases } : { leases, owner_threads: ownerThreads }
    },

    /**
     * Give a role's lease to a thread. An unheld lease is simply taken (first boot, or after a
     * release). A held one moves only in the retire-first order: the retiring holder's
     * schedule_task is deleted first, then the lease moves, then the old thread is settled
     * and the successor boots.
     */
    leaseMove(role: Role, input: LeaseMoveInput): { lease: Lease } {
      permit(role, 'lease_move')
      const of = requireTickingRole(input.role)
      requireText(input.to_thread_id, 'to_thread_id')
      if (input.host !== undefined) requireHost(input.host)
      return write(() => {
        const holder = holderOf(of)
        if (holder === input.to_thread_id) throw new Refused(`${holder} already holds the ${of} lease`)
        if (holder !== null) requireRetired(of, holder, input)
        const primaryHost = input.host ?? null
        upsertLease.run(of, input.to_thread_id, now(), input.to_thread_id, primaryHost)
        record('lease_moved', role, null, input.to_thread_id, { role: of, from: holder, host: primaryHost })
        return { lease: { thread_id: input.to_thread_id, since: iso(now()), primary_thread_id: input.to_thread_id, primary_host: primaryHost } }
      })
    },

    /**
     * A standby takes a lease while its holder is stalled (2+ missed ticks): the holder's host
     * is offline, so it cannot retire first. The primary is kept, so lease_reclaim can hand
     * the lease back. The AFK thread may fail over only its own lease; Aquila either.
     */
    leaseFailover(role: Role, input: LeaseHandoverInput): { lease: Lease } {
      permit(role, 'lease_failover')
      const of = requireOwnLease(role, input.role)
      requireText(input.to_thread_id, 'to_thread_id')
      return write(() => {
        const row = heldBy(of, input.from_thread_id)
        if (row.thread_id === input.to_thread_id) throw new Refused(`${input.to_thread_id} already holds the ${of} lease`)
        if (options.requireFailoverOverride === true && !leaseFailoverAllowedNow()) {
          throw new Refused(
            `lease_failover is refused: the owner has not allowed it (no live allow_lease_failover override on the directives record). ` +
              `The homelab owner chat is registered by the failover script instead (argus#228); set the override to allow a lease failover again.`,
          )
        }
        const { missed, lastSeen } = holderMissed(of, row)
        const unanswered = wakeUnanswered(of, String(row.thread_id))
        if (missed < 2) {
          throw new Refused(
            `${String(row.thread_id)} is not stalled (${missed} missed tick(s), last seen ${iso(lastSeen)}${unanswered ? ', wake unanswered but that alone is only late' : ''}): a failover needs 2 missed ticks`,
          )
        }
        const started = holderTickStarted(of, row)
        if (started !== null) {
          throw new Refused(
            `${String(row.thread_id)} is stalled (${missed} missed tick(s), last seen ${iso(lastSeen)}) but its tick run started ${Math.floor((now() - started.since) / 60_000)} min ago ` +
              `(wake "${started.reason}" sent at ${iso(started.since)}, after the stall began): a failover waits until that wake has gone unanswered for ${WAKE_ACK_MS / 60_000} min`,
          )
        }
        const primary = optionalText(row.primary_thread_id) ?? String(row.thread_id)
        const primaryHost = optionalText(row.primary_host) as Host | null
        upsertLease.run(of, input.to_thread_id, now(), primary, primaryHost)
        acknowledgeWake(of, input.to_thread_id)
        record(
          'lease_failover',
          role,
          null,
          input.to_thread_id,
          { role: of, from: String(row.thread_id), missed_ticks: missed, unanswered_wake: unanswered },
          'direction',
        )
        return { lease: { thread_id: input.to_thread_id, since: iso(now()), primary_thread_id: primary, primary_host: primaryHost } }
      })
    },

    /**
     * Hand a failed-over lease back to its primary, which may do so at any time once it is back.
     * WSL2's primary changes thread id often (argus#1046), so a new thread on the lease's
     * primary_host also reclaims it when it passes that host, and becomes the primary.
     */
    leaseReclaim(role: Role, input: LeaseHandoverInput): { lease: Lease } {
      permit(role, 'lease_reclaim')
      const of = requireOwnLease(role, input.role)
      requireText(input.to_thread_id, 'to_thread_id')
      if (input.host !== undefined) requireHost(input.host)
      return write(() => {
        const row = heldBy(of, input.from_thread_id)
        const primary = optionalText(row.primary_thread_id)
        const primaryHost = optionalText(row.primary_host) as Host | null
        const isPrimary = primary !== null && input.to_thread_id === primary
        const onPrimaryHost = input.host !== undefined && primaryHost !== null && input.host === primaryHost
        if (!isPrimary && !onPrimaryHost) {
          throw new Refused(
            `only the ${of} lease's primary (${primary ?? 'none recorded'}${primaryHost === null ? '' : ` on ${primaryHost}`}) or a new thread on its primary host, passing host, can reclaim it`,
          )
        }
        if (String(row.thread_id) === input.to_thread_id) throw new Refused(`${input.to_thread_id} already holds the ${of} lease`)
        upsertLease.run(of, input.to_thread_id, now(), input.to_thread_id, primaryHost)
        acknowledgeWake(of, input.to_thread_id)
        record('lease_reclaimed', role, null, input.to_thread_id, { role: of, from: String(row.thread_id), host: input.host ?? null }, 'direction')
        return { lease: { thread_id: input.to_thread_id, since: iso(now()), primary_thread_id: input.to_thread_id, primary_host: primaryHost } }
      })
    },

    /** Rollback: release a role's lease so no thread's tick counts until the next move. */
    leaseRelease(role: Role, input: LeaseReleaseInput): { released: Lease } {
      permit(role, 'lease_release')
      const of = requireTickingRole(input.role)
      return write(() => {
        const row = selectLease.get(of) as Row | undefined
        if (!row) throw new Refused(`nobody holds the ${of} lease`)
        requireRetired(of, String(row.thread_id), input)
        deleteLease.run(of)
        record('lease_released', role, null, String(row.thread_id), { role: of })
        return { released: leaseOf(row) }
      })
    },

    statusRead(role: Role, of: TickingRole = 'afk') {
      permit(role, 'status_read')
      const row = selectStatus.get(of) as Row | undefined
      const counts = Object.fromEntries((countSlots.all() as Row[]).map((count) => [String(count.state), Number(count.n)]))
      const perHost = placedByHost(exemptionsNow(), true)
      // argus-config#1688: a slot parked on an approval prompt still holds its place, so it counts as used.
      const used = totalPlaced(perHost)
      const cap = row?.slot_cap === null || row?.slot_cap === undefined ? null : Number(row.slot_cap)
      const pending_approvals = Object.fromEntries((selectApprovals.all() as Row[]).map((slot) => [String(slot.issue), Number(slot.pending_approvals)]))
      const hostCaps = hostCapsOf(row)
      const slots = {
        cap,
        used,
        free: cap === null ? null : Math.max(0, cap - used),
        hosts: Object.fromEntries(HOSTS.map((host) => [host, { used: perHost[host], cap: hostCaps?.[host] ?? null }])),
        parked: counts.parked ?? 0,
        ready: counts.ready ?? 0,
        holding: Number((countHolding.get() as Row).n),
        awaiting_ci: counts.awaiting_ci ?? 0,
        merged: counts.merged ?? 0,
        awaiting_ci_cap: awaitingCiCap(),
        pending_approvals,
        budget_exempt_running: budgetExemptRunning(),
      }
      const cadence_minutes = cadenceMs / 60_000
      const wakeThread = holderOf(of) ?? (row ? String(row.thread_id) : null)
      const wakeRow = wakeThread === null ? undefined : (selectWake.get(of, wakeThread) as Row | undefined)
      const pendingSince = wakeRow?.pending_since == null ? null : Number(wakeRow.pending_since)
      const tickProvenance = {
        // Model ticks are counted from the argus#831 migration; earlier ticks were not logged.
        ticks: tickCounts(of),
        wake: {
          thread_id: wakeThread,
          last_wake_at: wakeRow ? iso(Number(wakeRow.last_wake_at)) : null,
          last_reason: wakeRow ? String(wakeRow.last_reason) : null,
          pending_since: pendingSince === null ? null : iso(pendingSince),
          ack_due_at: pendingSince === null ? null : iso(pendingSince + WAKE_ACK_MS),
          unanswered: wakeThread !== null && wakeUnanswered(of, wakeThread),
        },
      }

      if (!row) {
        const { statuses: providers } = evaluateProviders('unknown', null)
        return {
          role: of,
          thread_id: null,
          last_tick_at: null,
          directives_version: null,
          needs_owner: [],
          errors: [],
          notes: [],
          pressure: {
            level: 'unknown',
            window_used_percent: null,
            weekly_used_percent: null,
            weekly_resets_at: null,
            weekly_pace: null,
            weekly_headroom_points: null,
            burn_per_day: null,
            allowance_per_day: null,
            budget_ratio: null,
            budget_rung: null,
            budget_rung_held: false,
            budget_rung_released: false,
            projected_week_end_percent: null,
            reserve_percent: null,
            effective_slot_cap: null,
            ...slotCapShown(null, null),
            providers,
          },
          slots,
          status_card: null,
          liveness: { state: livenessState(of), missed_ticks: null, cadence_minutes, next_due_at: null },
          last_activity_at: null,
          last_model_tick_at: null,
          last_tick_recorded_by: null,
          ...tickProvenance,
        }
      }

      const rawWeekly = weeklyOf(row)
      const resolvedPressure = pressureOf(row)
      const weekly = resolvedPressure.weekly
      const budgetRung = resolvedPressure.budgetRung ?? weekly?.rung ?? null
      const { statuses: providers } = evaluateProviders(resolvedPressure.windowLevel, rawWeekly)
      const lastTick = Number(row.last_tick_at)
      const lastSeen = lastSeenOf(of, row)
      const missed = missedSince(lastSeen)
      const state = livenessState(of)
      const lease = selectLease.get(of) as Row | undefined
      const activityAt = lease ? holderActivityAt(of, String(lease.thread_id)) : null
      return {
        role: of,
        thread_id: String(row.thread_id),
        last_tick_at: iso(lastTick),
        last_activity_at: activityAt === null ? null : iso(activityAt),
        last_model_tick_at: row.last_model_tick_at === null ? null : iso(Number(row.last_model_tick_at)),
        last_tick_recorded_by: String(row.last_recorded_by) as TickRecorder,
        directives_version: String(row.directives_version),
        needs_owner: JSON.parse(String(row.needs_owner)) as string[],
        errors: JSON.parse(String(row.errors)) as string[],
        notes: JSON.parse(String(row.notes)) as string[],
        pressure: {
          level: resolvedPressure.level,
          window_used_percent: row.window_used_percent === null ? null : Number(row.window_used_percent),
          weekly_used_percent: weekly?.used ?? null,
          weekly_resets_at: weekly ? iso(weekly.resetsAt) : null,
          weekly_pace: weekly?.pace ?? null,
          weekly_headroom_points: weekly?.headroom ?? null,
          burn_per_day: weekly?.burnPerDay ?? null,
          allowance_per_day: weekly?.allowancePerDay ?? null,
          budget_ratio: weekly?.ratio ?? null,
          budget_rung: budgetRung,
          budget_rung_held: weekly?.held ?? false,
          budget_rung_released: false,
          projected_week_end_percent: weekly?.projectedEnd ?? null,
          reserve_percent: weekly?.reservePercent ?? null,
          effective_slot_cap: effectiveCapOf(cap, weekly, budgetRung),
          ...slotCapShown(cap, weekly, budgetRung),
          ...budgetOverrideShown(weekly),
          budget_exempt_repos: exemptReposOf(row),
          budget_exempt_issues: exemptIssuesOfDirectives(),
          providers,
        },
        slots,
        status_card: statusCardOf(row),
        liveness: { state, missed_ticks: missed, cadence_minutes, next_due_at: iso(lastSeen + cadenceMs) },
        ...tickProvenance,
      }
    },

    childStart(
      role: Role,
      input: { thread_id: string; purpose: string; issue?: string; owner_exception?: string; caller_thread_id?: string },
    ): { child: Child } {
      permit(role, 'child_start')
      requireText(input.thread_id, 'thread_id')
      requireText(input.purpose, 'purpose')
      if (input.issue !== undefined) requireIssue(input.issue)
      if (input.owner_exception !== undefined) requireIssue(input.owner_exception)
      return write(() => {
        requireDirectionLease(role, input.caller_thread_id, 'child_start')
        if (selectChild.get(input.thread_id)) throw new Refused(`child ${input.thread_id} is already in the ledger`)
        refuseIfResearchChildHeld(input)
        db.prepare('INSERT INTO ledger_children (thread_id, purpose, issue, started_at) VALUES (?, ?, ?, ?)').run(
          input.thread_id,
          input.purpose,
          input.issue ?? null,
          now(),
        )
        recordLedger('child_started', input.thread_id, { issue: input.issue ?? null })
        touchHolder('direction', holderOf('direction'))
        return { child: toChild(selectChild.get(input.thread_id) as Row) }
      })
    },

    childClose(role: Role, input: { thread_id: string; outcome: ChildOutcome; note?: string }): { child: Child } {
      permit(role, 'child_close')
      refuseIfVerdictUnsettled(input.thread_id)
      return write(() => {
        const row = selectChild.get(input.thread_id) as Row | undefined
        if (!row) throw new Refused(`no child ${input.thread_id} in the ledger`)
        if (row.closed_at !== null) throw new Refused(`child ${input.thread_id} is already closed (${String(row.outcome)})`)
        db.prepare('UPDATE ledger_children SET closed_at = ?, outcome = ?, note = ? WHERE thread_id = ?').run(
          now(),
          input.outcome,
          input.note ?? null,
          input.thread_id,
        )
        recordLedger('child_closed', input.thread_id, { outcome: input.outcome })
        touchHolder('direction', holderOf('direction'))
        return { child: toChild(selectChild.get(input.thread_id) as Row) }
      })
    },

    /**
     * argus#51: a call that names its own thread (`caller_thread_id`, or `thread_id` on a tick or
     * a worker's slot call) is checked against X-T3-Thread-Id, the thread id the harness's
     * headersHelper sends from the session's own environment. The argument is self-asserted and a
     * fork inherits its parent's id; the header is not, so a fork naming its parent is refused and
     * leaves a lease_conflict event for the holder's next gate (not for a worker, which holds no lease). Returns the thread id the call acts
     * as: the header when sent (so omitting `caller_thread_id` does not skip the lease check),
     * else what the call named. With no header the call is accepted until `requireThreadHeader`
     * is on, once every caller sends it; the first such call per thread is logged.
     */
    checkCallerThread(role: Role, tool: ToolName, named: string | undefined, header: string | undefined): string | undefined {
      if (header === undefined) {
        if (options.requireThreadHeader) {
          throw new Refused(`${tool} needs the X-T3-Thread-Id header: the session's headersHelper sends it, so the call cannot name another thread. Update the helper and reconnect the MCP server.`)
        }
        const key = `${role}:${named ?? ''}`
        if (named !== undefined && named !== '' && !headerMissingSeen.has(key)) {
          headerMissingSeen.add(key)
          warn(`loop-state-mcp: ${role} call ${tool} from ${named} sent no X-T3-Thread-Id, so its thread id is self-asserted`)
        }
        return named
      }
      if (named === undefined || named === '' || named === header) return header
      if (role === 'worker') {
        // A worker holds no lease, so its wrong thread id (the orchestrator's, a T3 id in place of the session's)
        // is a bad argument, not a lease conflict: refuse it with no event, so it wakes no gate and opens no outage.
        warn(`loop-state-mcp: worker call ${tool} named thread ${named}, but the session is ${header}: refused`)
        throw new Refused(`${tool} names thread ${named}, but this session is ${header} (X-T3-Thread-Id): refused. Pass ${header} as your own thread id.`)
      }
      write(() => {
        record('lease_conflict', role, null, header, { role, tool, named, header, reason: 'thread_header_mismatch' }, 'direction')
        throw new LeaseRefused(
          `${tool} names thread ${named}, but this session is ${header} (X-T3-Thread-Id): refused. A forked thread must pass its own thread id, not its parent's.`,
        )
      })
      return header
    },

    /**
     * An owner turn in Aquila's thread: sets last_owner_turn, and hands over the "since you
     * left" record once. `stepping_away` switches to away at once. `caller_thread_id` must be
     * the direction lease holder (argus#1042).
     */
    ownerTurn(
      role: Role,
      input: { stepping_away?: boolean; caller_thread_id?: string } = {},
    ): { owner: OwnerPresence; since_you_left: AwayNote[]; warning?: string } {
      permit(role, 'owner_turn')
      return write(() => {
        const warning = requireDirectionLease(role, input.caller_thread_id)
        const at = now()
        db.prepare(
          `INSERT INTO ledger_owner (id, last_turn_at, stepped_away) VALUES (1, ?, ?)
           ON CONFLICT (id) DO UPDATE SET last_turn_at = excluded.last_turn_at, stepped_away = excluded.stepped_away`,
        ).run(at, input.stepping_away ? 1 : 0)
        if (input.caller_thread_id) touchOwnerThreadTurn.run(at, input.caller_thread_id)
        const notes = (selectPendingNotes.all() as Row[]).map(toAwayNote)
        db.prepare('UPDATE ledger_away_notes SET presented_at = ? WHERE presented_at IS NULL').run(at)
        recordLedger('owner_turn', null, { stepping_away: input.stepping_away === true })
        return warning === null ? { owner: ownerPresence(), since_you_left: notes } : { owner: ownerPresence(), since_you_left: notes, warning }
      })
    },

    /**
     * argus#54: register the owner chat of a host, so the tick thread can hold the direction lease while the
     * owner chat still counts for presence (owner_turn). Only the direction holder, in a turn the owner is
     * driving. It is kept apart from the lease row: lease_move, lease_release, lease_failover and lease_reclaim
     * leave it alone.
     * argus#71: the host's current owner chat may call it too, to name its successor (the owner starts the new
     * chat, which asks the old one), within 30 minutes of its own owner_turn. A chat registered for another host
     * is no such caller and is refused as any non-holder is.
     */
    ownerThreadSet(
      role: Role,
      input: { host: string; thread_id: string; caller_thread_id?: string; failover?: boolean },
    ): { owner_threads: Record<Host, string | null> } {
      permit(role, 'owner_thread_set')
      requireHost(input.host)
      requireText(input.thread_id, 'thread_id')
      return write(() => {
        const caller = input.caller_thread_id
        const current = optionalText((selectOwnerThreadByHost.get(input.host) as Row | undefined)?.thread_id)
        let viaFailover = false
        if (caller !== undefined && caller !== '' && caller !== holderOf('direction') && caller === current) {
          requireOwnerChatPresent(caller, 'the owner chat changes')
        } else if (input.failover === true && caller !== holderOf('direction')) {
          requireFailoverRegistration(input.host, caller)
          viaFailover = true
        } else {
          requireDirectionLease(role, caller, 'owner_thread_set')
          const presence = ownerPresence()
          if (!presence.present) {
            const last = presence.stepped_away ? 'the owner stepped away' : presence.last_turn_at ? `the last owner turn was ${presence.last_turn_at}` : 'no owner turn is recorded'
            throw new Refused(`the owner is not present (${last}): the owner thread is registered only in a turn the owner is driving. Call owner_turn on the owner's turn, then register it.`)
          }
        }
        const previous = current
        upsertOwnerThread.run(input.host, input.thread_id, now())
        recordLedger('owner_thread_set', input.caller_thread_id as string, {
          host: input.host,
          thread_id: input.thread_id,
          previous,
          ...(viaFailover ? { failover: true } : {}),
        })
        return { owner_threads: this.leaseRead(role).owner_threads as Record<Host, string | null> }
      })
    },

    /**
     * argus#54: refuse a write whose caller is a registered owner thread (and not the holder). The owner chat
     * calls owner_turn and nothing else; every other loop-state write is the tick thread's. Names the holder and
     * leaves a lease_conflict event for the holder's next gate, as a stray thread's refusal does. `threadIds` are
     * the session's X-T3-Thread-Id and any thread the call names. A call from no registered owner thread is not
     * touched, so with no `owner_thread_set` ever called this changes nothing.
     */
    refuseOwnerThread(role: Role, tool: string, threadIds: (string | undefined)[]): void {
      const named = threadIds.filter((id): id is string => id !== undefined && id !== '' && isOwnerThread(id))
      if (named.length === 0) return
      write(() => {
        const holder = holderOf('direction')
        const caller = named.find((id) => id !== holder)
        if (caller === undefined) return
        record('lease_conflict', role, null, caller, { role, holder, tool, reason: 'owner_thread_write' }, 'direction')
        const who = holder === null ? 'no thread holds the direction lease' : `the direction lease is held by ${holder}`
        throw new LeaseRefused(`${who}, not ${caller}: ${tool} is refused. ${caller} is the registered owner chat; it calls owner_turn and makes no other loop-state write.`)
      })
    },

    /**
     * argus#228: append one line to the relay queue, for the WSL2 tick to read and drain on return.
     * The direction lease holder may append, and so may a registered owner chat (either host: the
     * homelab chat is the one expected to use it while WSL2 is away). No owner presence is required:
     * the chat often queues the line after the owner's turn that prompted it has ended. A stray
     * direction thread is refused as owner_turn refuses it, naming the holder. The append is a loop
     * event, so the tick gates report it and a returned tick wakes for it.
     */
    relayAppend(role: Role, input: { text: string; issue?: string; caller_thread_id?: string }): { entry: RelayEntry } {
      permit(role, 'relay_append')
      requireText(input.text, 'text')
      if (input.issue !== undefined) requireIssue(input.issue)
      return write(() => {
        const caller = input.caller_thread_id
        if (caller === undefined || caller === '' || !isOwnerThread(caller)) requireDirectionLease(role, caller, 'relay_append')
        const at = now()
        const inserted = insertRelay.run(at, caller as string, input.text, input.issue ?? null)
        const id = Number(inserted.lastInsertRowid)
        record('relay_appended', role, input.issue ?? null, caller as string, { id })
        return { entry: { id, at: iso(at), from_thread_id: caller as string, text: input.text, issue: input.issue ?? null } }
      })
    },

    /**
     * argus#409: record one owner ruling. source_link is unique: a source already recorded returns the row it made
     * with recorded: false and changes nothing. supersedes names the ruling this one replaces, which then stops
     * showing as current. Refuses text that looks like a credential: a ruling is a summary and a link.
     */
    rulingRecord(role: Role, input: RulingInput): { recorded: boolean; ruling: RulingView } {
      permit(role, 'ruling_record')
      const scope = requireRulingScope(input.scope)
      const question = requireRulingField(input.question, 'question', RULING_QUESTION_LIMIT)
      const ruling = requireRulingField(input.ruling, 'ruling', RULING_TEXT_LIMIT)
      const reRaise = input.re_raise_condition === undefined ? null : requireRulingField(input.re_raise_condition, 're_raise_condition', RULING_TEXT_LIMIT)
      if (!/^https:\/\/\S+$/.test(input.source_link)) throw new Refused('source_link must be an https link')
      const decidedAt = input.decided_at === undefined ? now() : parseRulingTime(input.decided_at, 'decided_at')
      const expiresAt = input.expires_at === undefined ? null : parseRulingTime(input.expires_at, 'expires_at')
      if (expiresAt !== null && expiresAt <= decidedAt) throw new Refused('expires_at must be after decided_at')
      return write(() => {
        requireDirectionLease(role, input.caller_thread_id, 'ruling_record')
        const existing = selectRulingBySource.get(input.source_link) as Row | undefined
        if (existing !== undefined) return { recorded: false, ruling: toRulingView(existing) }
        if (input.supersedes !== undefined && selectRulingById.get(input.supersedes) === undefined) {
          throw new Refused(`supersedes names no ruling: ${input.supersedes}`)
        }
        const inserted = insertRuling.run(
          now(),
          scope.kind,
          scope.value,
          question,
          ruling,
          input.source_link,
          decidedAt,
          expiresAt,
          reRaise,
          input.supersedes ?? null,
        )
        const id = Number(inserted.lastInsertRowid)
        record('ruling_recorded', role, scope.kind === 'issue' ? scope.value : null, null, { id, source_link: input.source_link })
        return { recorded: true, ruling: toRulingView(selectRulingById.get(id) as Row) }
      })
    },

    /**
     * issue 456: record a file's worth of settled rulings. Each `action: record` entry goes through rulingRecord, so
     * it gets the same checks and the same direction lease; other actions are skipped. A refused entry is listed with
     * its index and the rest still import. A source already held counts as unchanged, so a second import records nothing.
     */
    rulingImport(role: Role, input: { caller_thread_id?: string; entries: Record<string, unknown>[] }): RulingImportResult {
      permit(role, 'ruling_import')
      const result: RulingImportResult = { recorded: 0, unchanged: 0, skipped: 0, refused: [] }
      input.entries.forEach((entry, index) => {
        if (entry.action !== 'record') {
          result.skipped += 1
          return
        }
        const { action: _action, ...ruling } = entry
        try {
          const outcome = this.rulingRecord(role, { ...(ruling as unknown as RulingInput), caller_thread_id: input.caller_thread_id })
          if (outcome.recorded) result.recorded += 1
          else result.unchanged += 1
        } catch (error) {
          if (!(error instanceof Refused)) throw error
          result.refused.push({ index, reason: error.message })
        }
      })
      return result
    },

    /**
     * argus#409: has this been decided? Matches the issue (and its repo), the repo, or the free-text query, among
     * current rulings only: never an expired or superseded one. A scope or exact-question hit is exact; a hit on
     * half the query's words or more is similar. At most 3 matches in 800 characters, but the first match is always kept (argus#419), and `omitted` counts the rest. An empty result is an explicit
     * no_match, never an error. This only informs: it grants no approval.
     */
    rulingLookup(role: Role, input: RulingLookup): RulingLookupResult {
      permit(role, 'ruling_lookup')
      if (input.issue === undefined && input.repo === undefined && input.query === undefined) {
        throw new Refused('ruling_lookup needs an issue, a repo or a query')
      }
      if (input.issue !== undefined) requireIssue(input.issue)
      if (input.repo !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repo)) {
        throw new Refused(`repo must be owner/repo, got "${input.repo}"`)
      }
      const issueRepo = input.issue?.split('#')[0]
      const repo = input.repo ?? issueRepo
      const queryText = input.query ?? ''
      const queryKey = normaliseRulingText(queryText)
      const terms = queryTerms(queryText)
      const current = (selectCurrentRulings.all(now()) as Row[]).map(toRulingView)

      const matched: { view: RulingView; match: 'exact' | 'similar' }[] = []
      for (const view of current) {
        const scopeHit = view.scope.kind === 'issue' ? view.scope.value === input.issue : view.scope.kind === 'repo' && view.scope.value === repo
        const questionHit = queryKey !== '' && normaliseRulingText(view.question) === queryKey
        if (scopeHit || questionHit) matched.push({ view, match: 'exact' })
        else if (isSimilarText(terms, `${view.question} ${view.ruling}`)) matched.push({ view, match: 'similar' })
      }
      if (matched.length === 0) return { status: 'no_match', matches: [], conflict: false, text: 'No ruling matches.' }

      const conflict = matched.some(
        (left, leftAt) =>
          matched.some(
            (right, rightAt) =>
              rightAt > leftAt &&
              normaliseRulingText(left.view.question) === normaliseRulingText(right.view.question) &&
              normaliseRulingText(left.view.ruling) !== normaliseRulingText(right.view.ruling),
          ),
      )
      const ranked = [...matched.filter((hit) => hit.match === 'exact'), ...matched.filter((hit) => hit.match === 'similar')]
      const entries: RulingReplyEntry[] = ranked.map(({ view, match }) => ({
        match,
        scope: view.scope,
        question: view.question,
        ruling: view.ruling,
        source_link: view.source_link,
        decided_at: view.decided_at,
        expires_at: view.expires_at,
        re_raise_condition: view.re_raise_condition,
      }))
      const fittedEntries = fitRulingReply(entries)
      return { status: 'match', matches: fittedEntries, conflict, omitted: entries.length - fittedEntries.length }
    },

    /** argus#228: the pending relay lines, oldest first. A read drains nothing. */
    relayRead(role: Role): { relay: RelayEntry[] } {
      permit(role, 'relay_read')
      return { relay: (selectPendingRelay.all() as Row[]).map(toRelayEntry) }
    },

    /**
     * argus#228: drain relay lines the caller has acted on: all pending, or the `ids` named (unknown
     * and already-drained ids drain nothing). Only the holder of the caller's own role lease drains,
     * so the homelab chat cannot empty the queue before the WSL2 tick sees it; a non-holder is
     * refused naming the holder, as a slot write is. Returns the drained ids, oldest first.
     */
    relayDrain(role: Role, input: { ids?: number[]; caller_thread_id?: string }): { drained: number[] } {
      permit(role, 'relay_drain')
      const ids = input.ids ?? []
      for (const id of ids) {
        if (!Number.isInteger(id) || id < 1) throw new Refused(`relay_drain ids must be positive whole numbers, got ${JSON.stringify(id)}`)
      }
      return write(() => {
        const caller = input.caller_thread_id
        if (caller === undefined || caller === '') {
          throw new Refused(`relay_drain must name your own thread as caller_thread_id: the ${role} lease is checked against it`)
        }
        const of = role as TickingRole
        const holder = holderOf(of)
        if (holder !== caller) {
          record('lease_conflict', role, null, caller, { role: of, holder, tool: 'relay_drain' }, 'direction')
          const who = holder === null ? `no thread holds the ${of} lease` : `the ${of} lease is held by ${holder}`
          throw new LeaseRefused(`${who}, not ${caller}: relay_drain is refused. Only the ${of} lease holder drains the relay queue.`)
        }
        touchHolder(of, caller)
        const wanted = input.ids === undefined ? null : new Set(ids)
        const drained: number[] = []
        for (const row of selectPendingRelay.all() as Row[]) {
          const id = Number(row.id)
          if (wanted !== null && !wanted.has(id)) continue
          drainRelayEntry.run(now(), caller, id)
          drained.push(id)
        }
        if (drained.length > 0) record('relay_drained', role, null, caller, { ids: drained })
        return { drained }
      })
    },

    awayNote(role: Role, input: { text: string; issue?: string; caller_thread_id?: string }): { note: AwayNote } {
      permit(role, 'away_note')
      requireText(input.text, 'text')
      if (input.issue !== undefined) requireIssue(input.issue)
      return write(() => {
        requireDirectionLease(role, input.caller_thread_id, 'away_note')
        db.prepare('INSERT INTO ledger_away_notes (at, text, issue) VALUES (?, ?, ?)').run(now(), input.text, input.issue ?? null)
        recordLedger('away_noted', null, { issue: input.issue ?? null })
        return { note: { at: iso(now()), text: input.text, issue: input.issue ?? null } }
      })
    },

    /**
     * Stall-outage state: report whether the AFK loop is stalled right now. Returns `outage`
     * the first time it is (one push per outage), `recovery` the first time it is not after
     * that, and null otherwise.
     */
    outageObserve(
      role: Role,
      input: { stalled: boolean; reason?: string; caller_thread_id?: string },
    ): { notify: 'outage' | 'recovery' | null; outage: Outage | null } {
      permit(role, 'outage_observe')
      if (input.stalled) requireText(input.reason ?? '', 'reason')
      return write(() => {
        requireDirectionLease(role, input.caller_thread_id, 'outage_observe')
        const open = selectOpenOutage.get() as Row | undefined
        if (input.stalled) {
          if (open) return { notify: null, outage: toOutage(open) }
          db.prepare('INSERT INTO ledger_outages (reason, opened_at) VALUES (?, ?)').run(input.reason as string, now())
          recordLedger('outage_opened', null, { reason: input.reason })
          return { notify: 'outage', outage: toOutage(selectOpenOutage.get() as Row) }
        }
        if (!open) return { notify: null, outage: null }
        db.prepare('UPDATE ledger_outages SET closed_at = ? WHERE id = ?').run(now(), Number(open.id))
        recordLedger('outage_closed', null, { reason: String(open.reason) })
        return { notify: 'recovery', outage: { ...toOutage(open), closed_at: iso(now()) } }
      })
    },

    ledgerRead(role: Role, options: { include_closed?: boolean } = {}) {
      permit(role, 'ledger_read')
      const children = db
        .prepare(`SELECT * FROM ledger_children ${options.include_closed ? '' : 'WHERE closed_at IS NULL'} ORDER BY started_at, thread_id`)
        .all() as Row[]
      const outage = selectOpenOutage.get() as Row | undefined
      return {
        owner: ownerPresence(),
        children: children.map(toChild),
        since_you_left: (selectPendingNotes.all() as Row[]).map(toAwayNote),
        outage: outage ? toOutage(outage) : null,
      }
    },

    /**
     * The directives record: the current version, one named by `version`, and with `history` the
     * summary of every version, newest first. Null when none has been set or imported.
     */
    directivesRead(role: Role, input: { version?: number; history?: boolean } = {}): { directives: DirectivesEntry | null; history?: DirectivesSummary[] } {
      permit(role, 'directives_read')
      const row = (input.version === undefined ? selectCurrentDirectives.get() : selectDirectives.get(input.version)) as Row | undefined
      if (!row && input.version !== undefined) throw new Refused(`no directives version ${input.version}`)
      const directives = row ? toDirectives(row) : null
      return input.history ? { directives, history: (selectDirectivesHistory.all() as Row[]).map(toDirectivesSummary) } : { directives }
    },

    /**
     * Set the directives: a new version, numbered by the server. Accepted only from the thread
     * holding the direction lease, in a turn the owner is driving (owner_turn within the
     * presence window, not stepped away), against the version the caller last read.
     *
     * argus#75: the change is the whole `record`, or a `patch` applied to the current version, which
     * names only the keys it changes. Either way the answer carries `changes`, a key-by-key diff
     * against the version before, so a slip in an unrelated key shows.
     */
    directivesSet(
      role: Role,
      input: { record?: unknown; patch?: unknown; reason: string; expected_version: number; caller_thread_id?: string },
    ): { directives: DirectivesEntry; changes: DirectivesChange[] } {
      permit(role, 'directives_set')
      if (input.record !== undefined && input.patch !== undefined) throw new Refused('send a record or a patch, not both')
      if (input.record === undefined && input.patch === undefined) throw new Refused('send a record (the whole record) or a patch (the keys that change)')
      const fullRecord = input.record === undefined ? null : requireValidDirectives(input.record)
      requireText(input.reason, 'reason')
      if (!Number.isInteger(input.expected_version) || input.expected_version < 0) {
        throw new Refused('expected_version must be the version you last read (0 when none has been set)')
      }
      return write(() => {
        const caller = input.caller_thread_id
        if (caller !== undefined && caller !== '' && caller !== holderOf('direction') && isOwnerThread(caller)) {
          requireOwnerChatPresent(caller, 'directives change')
        } else {
          requireDirectionLease(role, caller, 'directives_set')
          const presence = ownerPresence()
          if (!presence.present) {
            const last = presence.stepped_away ? 'the owner stepped away' : presence.last_turn_at ? `the last owner turn was ${presence.last_turn_at}` : 'no owner turn is recorded'
            throw new Refused(`the owner is not present (${last}): directives change only in a turn the owner is driving. Call owner_turn on the owner's turn, then set them.`)
          }
        }
        const currentRow = selectCurrentDirectives.get() as Row | undefined
        const current = Number(currentRow?.version ?? 0)
        if (input.expected_version !== current) {
          throw new Refused(`directives changed since you read them: the current version is ${current}, not ${input.expected_version}. Read them again and re-apply the change.`)
        }
        const previous = currentRow ? (JSON.parse(String(currentRow.record)) as Record<string, unknown>) : {}
        let body = fullRecord
        if (body === null) {
          if (!currentRow) throw new Refused('there is no record to patch: no version has been set. Send the whole record.')
          const patched = applyDirectivesPatch(previous, input.patch)
          if ('problems' in patched) throw new Refused(`the directives patch is invalid:\n- ${patched.problems.join('\n- ')}`)
          body = requireValidDirectives(patched.record)
        }
        const version = current + 1
        insertDirectives.run(version, JSON.stringify(body), now(), input.caller_thread_id as string, 'owner', input.reason)
        record('directives_set', role, null, input.caller_thread_id as string, { version, reason: input.reason })
        return { directives: toDirectives(selectDirectives.get(version) as Row), changes: diffDirectives(previous, body) }
      })
    },

    /**
     * The one-off import from the directives file: records each version the file carried, in
     * order, keeping its number. Not a tool and not role-checked: the owner runs it on the host
     * (import-directives.ts). Each version must be above the one before it, and the whole call
     * writes nothing if any is invalid.
     */
    directivesImport(entries: { version: number; record: unknown; reason: string }[]): { imported: number[]; current: number } {
      for (const entry of entries) {
        if (!Number.isInteger(entry.version) || entry.version <= 0) throw new Refused(`version must be a positive whole number, got ${String(entry.version)}`)
        requireValidDirectives(entry.record)
      }
      return write(() => {
        const imported: number[] = []
        for (const entry of entries) {
          const current = currentDirectivesVersion()
          if (entry.version <= current) throw new Refused(`version ${entry.version} is not above the current ${current}`)
          insertDirectives.run(entry.version, JSON.stringify(entry.record), now(), null, 'import', entry.reason)
          record('directives_set', 'direction', null, null, { version: entry.version, source: 'import' })
          imported.push(entry.version)
        }
        return { imported, current: currentDirectivesVersion() }
      })
    },

    close(): void {
      db.close()
    },
  }
}

export interface RulingScope {
  kind: 'issue' | 'repo' | 'global'
  value?: string
}

export interface RulingInput {
  caller_thread_id?: string
  scope: RulingScope
  question: string
  ruling: string
  source_link: string
  decided_at?: string
  expires_at?: string
  re_raise_condition?: string
  supersedes?: number
}

export interface RulingImportResult {
  recorded: number
  unchanged: number
  skipped: number
  refused: { index: number; reason: string }[]
}

export interface RulingLookup {
  issue?: string
  repo?: string
  query?: string
}

export interface RulingView {
  id: number
  scope: { kind: 'issue' | 'repo' | 'global'; value: string | null }
  question: string
  ruling: string
  source_link: string
  decided_at: string
  expires_at: string | null
  re_raise_condition: string | null
  supersedes: number | null
}

export type RulingLookupResult =
  | { status: 'match'; matches: RulingReplyEntry[]; conflict: boolean; omitted: number }
  | { status: 'no_match'; matches: []; conflict: false; text: string }

function requireRulingScope(scope: RulingScope): { kind: RulingScope['kind']; value: string | null } {
  if (scope.kind === 'global') {
    if (scope.value !== undefined) throw new Refused('a global ruling takes no scope value')
    return { kind: 'global', value: null }
  }
  if (scope.value === undefined) throw new Refused(`a ${scope.kind} ruling needs a scope value`)
  if (scope.kind === 'issue') return { kind: 'issue', value: requireIssue(scope.value) }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope.value)) throw new Refused(`repo scope must be owner/repo, got "${scope.value}"`)
  return { kind: 'repo', value: scope.value }
}

function requireRulingField(value: string, field: string, limit: number): string {
  requireText(value, field)
  if (value.length > limit) throw new Refused(`${field} is ${value.length} characters; the limit is ${limit}. Summarise it.`)
  if (containsSecret(value)) throw new Refused(`${field} looks like a credential; a ruling holds a summary and a link only`)
  return value
}

function parseRulingTime(value: string, field: string): number {
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) throw new Refused(`${field} must be an ISO date-time, got "${value}"`)
  return parsed
}

function toRulingView(row: Row): RulingView {
  const expires = row.expires_at === null ? null : Number(row.expires_at)
  const scopeValue = row.scope_value === null ? null : String(row.scope_value)
  return {
    id: Number(row.id),
    scope: { kind: String(row.scope_kind) as RulingView['scope']['kind'], value: scopeValue },
    question: String(row.question),
    ruling: String(row.ruling),
    source_link: String(row.source_link),
    decided_at: iso(Number(row.decided_at)),
    expires_at: expires === null ? null : iso(expires),
    re_raise_condition: row.re_raise_condition === null ? null : String(row.re_raise_condition),
    supersedes: row.supersedes_id === null ? null : Number(row.supersedes_id),
  }
}

/** Each step re-reads the version under the write lock, so two processes opening a fresh file cannot both apply it. */
function migrate(db: DatabaseSync) {
  for (;;) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const version = Number((db.prepare('PRAGMA user_version').get() as Row).user_version)
      const step = MIGRATIONS[version]
      if (step === undefined) {
        db.exec('COMMIT')
        return
      }
      db.exec(step)
      db.exec(`PRAGMA user_version = ${version + 1}`)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}
