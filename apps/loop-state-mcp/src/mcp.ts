import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import { THREAD_STATES } from './rebuild.js'
import type { Role } from './roles.js'
import {
  CHILD_OUTCOMES,
  HOSTS,
  PRESSURE_LEVELS,
  REPORT_OUTCOMES,
  Refused,
  SLOT_STATES,
  TOOL_ROLES,
  type LeaseCheck,
  type Slot,
  type Store,
  type ToolName,
} from './store.js'

const INSTRUCTIONS = `The loop-state db shared by the AFK backlog loop and Aquila: slots, loop status, the quiet-tick gate, leases and Aquila's ledger.
Your role comes from the token in your MCP config, and you see only the tools your role may call.
Each orchestrator role (afk, direction) has one lease; only the holding thread's ticks count. A homelab standby takes a lease only while its WSL2 holder is stalled (lease_failover), and the primary takes it back (lease_reclaim).
A slot is one issue a worker thread is on: running, parked (waiting on the owner's needs:owner answer), ready (un-parked, waiting for a free slot), awaiting_ci (its PR's checks are running; it counts toward no cap), or merged (a handed-over PR has merged; it counts toward no cap and waits only to be closed).
Results are JSON. Times are ISO 8601 UTC. An issue is named owner/repo#number, or ticket:<id> for a store-only ticket.`

const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] })
const failure = (value: string) => ({ content: [{ type: 'text' as const, text: value }], isError: true })

/** Issue 408: the compact slot row. The PR is the worker's report, or the CI ref an awaiting_ci slot waits on. */
const compactSlot = (slot: Slot) => ({
  issue: slot.issue,
  state: slot.state,
  host: slot.host,
  thread_id: slot.thread_id,
  pr: slot.report?.pr ?? slot.ci_ref ?? null,
})

/**
 * Issue 408: the status_tick reply. A recorded tick returns what the caller needs next (the lease, the
 * directives version, the effective pressure level, the slot cap) and every error and note in full. The
 * rest of the status stays in status_read. A refused tick returns its lease result unchanged.
 */
const tickReply = (tick: LeaseCheck & { recorded: boolean }, status: ReturnType<Store['statusRead']>) => {
  if (!tick.recorded) return tick
  return {
    recorded: true,
    holds_lease: tick.holds_lease,
    lease_holder: tick.lease_holder,
    thread_id: status.thread_id,
    directives_version: status.directives_version,
    pressure_level: status.pressure.level,
    slot_cap: status.slots.cap,
    errors: status.errors,
    notes: status.notes,
  }
}

/** Turn a refusal into a tool error the agent can read; anything else is a real fault. */
function guarded<A>(handler: (args: A) => unknown) {
  return async (args: A) => {
    try {
      return json(handler(args))
    } catch (error) {
      if (error instanceof Refused) return failure(error.message)
      throw error
    }
  }
}

const issue = z
  .string()
  .describe('The issue, as owner/repo#number (e.g. deanjstone/argus#701) or ticket:<id> for a store-only ticket (e.g. ticket:fix-login-redirect-0c8e55).')
const threadId = z.string().describe('A T3 thread id.')
const hostField = z.enum(HOSTS)

const callerThreadId = z
  .string()
  .optional()
  .describe(
    'Your own T3 thread id. A slot write counts only from the thread holding the afk lease: any other thread is refused, naming the holder. Always pass it; a call without it is accepted with a warning for now and will be refused in a later release.',
  )
const drainHost = hostField
  .optional()
  .describe(
    "Your own host. A thread that does not hold the lease may still wind down slots on its own host (the homelab standby's drain): it passes its host and the slot's host must match. Never for slot_start.",
  )

const providerReadingFieldsSchema = z
  .object({
    used_percent: z.number().optional().describe('The provider week used, 0-100. Give together with resets_at.'),
    resets_at: z.string().optional().describe('When the provider week resets, ISO 8601 UTC. Give together with used_percent.'),
    window_used_percent: z.number().optional().describe('The provider short/5-hour window used, 0-100.'),
    window_resets_at: z.string().optional().describe('When the provider short/5-hour window resets, ISO 8601 UTC. Give with window_used_percent.'),
    recorded_at: z.string().optional().describe('When the reading was taken, ISO 8601 UTC. Defaults to now.'),
    out_until: z.string().nullable().optional().describe('Retry time (ISO 8601 UTC): provider is out of routing until this time. Pass null to clear.'),
    reserve_percent: z.number().min(0).lt(100).optional().describe('Optional share of the week held back, 0 up to 100; default 10.'),
    window_days: z.number().positive().max(366).optional().describe('The provider usage window length in days (argus#248); default 7. Headroom is used% minus elapsed% of this window.'),
  })

const providerReadingSchema = providerReadingFieldsSchema
  .extend({
    pools: z
      .object({
        gemini: providerReadingFieldsSchema.strict().optional().describe('Antigravity Gemini pool reading (same fields as a provider reading).'),
        claude_gpt: providerReadingFieldsSchema.strict().optional().describe('Antigravity Claude and GPT pool reading: one quota shared by both (argus#305).'),
      })
      .strict()
      .optional()
      .describe('argus#305: Antigravity only. Per-pool readings: gemini (gemini-* models) and claude_gpt (claude-* and gpt-* models), each gated on its own line.'),
  })
  .strict()

const statusCardSchema = z
  .object({
    figures: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
      .optional()
      .describe('Named card figures written by Ops Manager for the hub (numbers, strings, booleans or null). Chat context size keys are refused (context size stays in the chat line).'),
    summary: z.string().optional().describe('Optional one-line summary for the status card.'),
    source_host: hostField.optional().describe('The host that produced these figures (wsl2, homelab or laptop), so the hub can show an away banner over the last figures during an outage.'),
    recorded_at: z.string().optional().describe('When the card figures were collected, ISO 8601 UTC. Defaults to now.'),
  })
  .strict()

const tickInput = {
  thread_id: z.string().describe('Your own T3 thread id.'),
  directives_version: z.string().describe('The version of the directives file this tick read.'),
  needs_owner: z
    .array(z.string())
    .describe('Every open needs:owner issue (owner/repo#number), from one gh search. Order does not matter.'),
  slot_cap: z.number().int().min(0).optional().describe('The total slot cap from the directives file (the name before ladder v2; total_cap is the same field and wins if both are given).'),
  total_cap: z.number().int().min(0).optional().describe('The total slot cap from the directives file: the sum of the host caps. Quota rungs lower it to 1.'),
  host_caps: z
    .object({ wsl2: z.number().int().min(0).optional(), homelab: z.number().int().min(0).optional(), laptop: z.number().int().min(0).optional() })
    .strict()
    .optional()
    .describe('Per-host slot caps from the directives file. slot_start is refused past the starting host\'s cap as well as the total. A host left out has no cap of its own; a status_tick that omits this records none.'),
  budget_exempt_repos: z
    .array(z.string())
    .optional()
    .describe('Repos (owner/repo) in the directives\' budget_exempt_repos: a running slot in one sits outside the total cap, the effective cap and the host caps: it is not counted when any slot starts, and its own start skips those caps. A listed repo keeps one running slot (a second start in it is refused), and no_new_slots and gate_only still refuse its starts. tick_gate carries the last list forward when it is omitted; a status_tick that omits it records none.'),
  reserve_percent: z
    .number()
    .min(0)
    .lt(100)
    .optional()
    .describe('The share of the week held back, from the directives file; default 10. The loop plans as if the week ends at 100 - reserve % used.'),
  errors: z.array(z.string()).optional().describe('Errors this tick hit, one line each.'),
  notes: z
    .array(z.string())
    .optional()
    .describe('Lines this tick reports that are not errors, one line each: a hold or a wait reason. Read back by status_read beside errors; a tick_gate that omits it carries the last list forward.'),
  window_used_percent: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe('The 5-hour window used, 0-100. The pressure level is derived from it.'),
  pressure: z
    .enum(PRESSURE_LEVELS)
    .optional()
    .describe('The window ladder level, when no percentage is available. Must agree with window_used_percent if both are given.'),
  weekly_used_percent: z
    .number()
    .optional()
    .describe('The week used, 0-100 (the usage endpoint\'s seven_day). Give it with weekly_resets_at. The remaining-budget ladder is derived from it (burn per day against what the rest of the week allows; gate_only once 100 - reserve_percent is used): the effective pressure level is the stricter of this and the window ladder.'),
  weekly_resets_at: z
    .string()
    .optional()
    .describe('When the week resets, ISO 8601 UTC (the usage endpoint\'s seven_day.resets_at). The week started 7 days before it.'),
  provider_readings: z
    .record(z.string(), providerReadingSchema)
    .optional()
    .describe('Per-provider weekly and short-window readings keyed by lowercase provider name (e.g. claude, codex, antigravity). Omitted providers keep their last reading until reset. A provider drops out at pace > 1.25 (claude and codex), at headroom over +10 (antigravity and claude-api, argus#248, over their window_days), under 10% left, or until out_until; budget rung follows the worst provider still in routing (not the headroom providers); Claude full stop (gate_only) stops Claude starts, not a start on a non-Claude provider (argus#270).'),
  status_card: statusCardSchema
    .optional()
    .describe('Status card figures written by Ops Manager for the hub (argus#230). Omitted, the last stored card carries forward so the hub can show the last figures during an outage. Chat context size is never stored here.'),
}

const pendingApprovals = z
  .record(z.string(), z.number().int().min(0))
  .optional()
  .describe(
    'Per running slot, the pendingRequestCount of its worker thread from t3_thread_read, keyed by issue (owner/repo#number). An issue left out keeps its last count; 0 clears it. Parking, closing or freeing a slot clears it too. Any running slot above 0 wakes the AFK thread through POST /wake/check.',
  )

/** Every MCP tool. `wake_check` is the loop-wake client's HTTP route, not a tool. */
export type McpToolName = Exclude<ToolName, 'wake_check'>

/**
 * argus#51: for every tool, the argument in which the caller names its own thread, or null when it names none. The
 * registration wrapper checks that argument against X-T3-Thread-Id before the handler runs, so no handler can
 * forget to: a thread id in an argument is self-asserted, and a fork inherits its parent's. The type requires an
 * entry for every tool, and test/self-thread.test.ts fails when an entry does not match the tool's input schema.
 *
 * `null` is right only when the tool names no caller: a read, or a write whose thread arguments name other threads
 * (lease_move's holder and taker, child_start's child).
 */
export const SELF_THREAD_ARG = {
  slot_start: 'caller_thread_id',
  slot_park: 'caller_thread_id',
  slot_close: 'caller_thread_id',
  slot_free: 'caller_thread_id',
  slot_unpark: 'caller_thread_id',
  slot_report: 'thread_id',
  slot_await_ci: 'thread_id',
  slot_resume_ci: null,
  slot_merged: null,
  slot_list: null,
  slot_rebuild: 'caller_thread_id',
  status_tick: 'thread_id',
  tick_gate: 'thread_id',
  tick_open: 'thread_id',
  status_read: null,
  lease_read: null,
  lease_move: null,
  lease_release: null,
  lease_failover: null,
  lease_reclaim: null,
  child_start: 'caller_thread_id',
  child_close: null,
  owner_turn: 'caller_thread_id',
  owner_thread_set: 'caller_thread_id',
  away_note: 'caller_thread_id',
  relay_append: 'caller_thread_id',
  relay_read: null,
  relay_drain: 'caller_thread_id',
  outage_observe: 'caller_thread_id',
  ledger_read: null,
  directives_read: null,
  directives_set: 'caller_thread_id',
  ruling_record: 'caller_thread_id',
  ruling_import: 'caller_thread_id',
  ruling_lookup: null,
} as const satisfies Record<McpToolName, 'caller_thread_id' | 'thread_id' | null>

/**
 * The write tools a registered owner chat may call (argus#54 owner_turn, argus#70 directives_set, argus#71
 * owner_thread_set). The wrapper does not refuse them as an owner thread's write; the store checks the chat's own
 * owner_turn for the last two.
 */
const OWNER_CHAT_TOOLS: ReadonlySet<string> = new Set(['owner_turn', 'directives_set', 'owner_thread_set', 'relay_append'])

/** One server per request: the transport is stateless, and the caller's role differs per request. */
export function createMcpServer(store: Store, role: Role, threadHeader?: string): McpServer {
  const server = new McpServer({ name: 'loop-state', version: '0.1.0' }, { instructions: INSTRUCTIONS })
  const offered = (tool: ToolName) => (TOOL_ROLES[tool] as readonly Role[]).includes(role)
  /**
   * Every tool is registered through this wrapper, which runs the two thread checks before the handler:
   * - argus#54: a registered owner thread (owner_thread_set) makes no loop-state write but owner_turn and, argus#70
   *   and argus#71, directives_set and owner_thread_set (the store checks the chat's own owner_turn). Every other write tool checks the session's own
   *   thread id, and any thread the call names, against it.
   * - argus#51: the argument SELF_THREAD_ARG names is checked against the session's own thread (X-T3-Thread-Id). A
   *   call naming another thread is refused; the handler receives the thread the call acts as, the header when the
   *   argument was left out.
   */
  const registerTool = server.registerTool.bind(server) as unknown as (
    name: string,
    config: { annotations?: { readOnlyHint?: boolean } },
    handler: (...params: unknown[]) => unknown,
  ) => unknown
  server.registerTool = ((name: string, config: { annotations?: { readOnlyHint?: boolean } }, handler: (...params: unknown[]) => unknown) => {
    if (!(name in SELF_THREAD_ARG)) throw new Error(`${name} has no SELF_THREAD_ARG entry: say which argument names the caller's own thread, or null`)
    const selfArg = SELF_THREAD_ARG[name as McpToolName]
    const checksOwnerThread = config.annotations?.readOnlyHint === false && !OWNER_CHAT_TOOLS.has(name)
    if (selfArg === null && !checksOwnerThread) return registerTool(name, config, handler)
    return registerTool(name, config, async (...params: unknown[]) => {
      // A tool with an input schema gets (args, extra); one without gets (extra): `extra` has no thread fields.
      const args = (params[0] ?? {}) as Record<string, unknown>
      const named = (field: string) => (typeof args[field] === 'string' ? (args[field] as string) : undefined)
      try {
        if (checksOwnerThread) store.refuseOwnerThread(role, name, [threadHeader, named('thread_id'), named('caller_thread_id')])
        if (selfArg === null) return handler(...params)
        const actingAs = store.checkCallerThread(role, name as McpToolName, named(selfArg), threadHeader)
        return handler({ ...args, [selfArg]: actingAs }, ...params.slice(1))
      } catch (error) {
        if (error instanceof Refused) return failure(error.message)
        throw error
      }
    })
  }) as typeof server.registerTool

  if (offered('slot_start')) {
    server.registerTool(
      'slot_start',
      {
        title: 'Start a slot',
        description:
          'Put a worker thread on an issue. Refused if the issue already holds a running slot, or is parked; a ready (un-parked) issue resumes here with its new thread. Also refused when the last recorded AFK tick put the effective pressure at no_new_slots or gate_only, or the running slots already fill the effective slot cap (the directives total cap; 0 once the budget ladder reaches no_new_slots), or the starting host already runs its own cap. argus#64: with a pace_slot_bonus in the directives the total cap is the bonus total_cap while the week pace is below its edge (a null or unreadable pace counts as below); status_read pressure shows pace_slot_bonus_active and slot_cap_reason. Running slots in a repo in budget_exempt_repos are not counted toward any of those caps, and a start in such a repo skips them; it is refused only if that repo already runs a slot. Pass budget_exempt: true for an issue labelled efficiency:orchestrator (argus#1171): the start is allowed at no_new_slots but still refused at gate_only, skips every cap, is not counted toward them while it runs, and only one budget-exempt slot, flagged or listed, runs at a time. Use Sonnet or Haiku for it. An issue in the directives\' budget_exempt_issues (argus#60) needs no flag: the server passes it at no_new_slots and gate_only, outside every cap, sharing that one running place (a flagged and a listed issue never run together); slot_list shows budget_exempt on each slot. argus#73: a live lift_budget_rung override in the directives lifts a budget rung of no_opus or no_new_slots (never gate_only) while the week used is under its ceiling: the effective cap becomes the override\'s slots, bounded by the total cap, and only its models (Sonnet, Haiku) may start; status_read pressure shows budget_override_until and budget_override_active. argus-config/1772: while a budget_lift_scope override is live and a lift is what lets the rung through, a start whose issue is in its issues, or whose map is in its maps, is refused otherwise.',
        inputSchema: {
          issue,
          thread_id: threadId.describe('The worker thread taking the issue.'),
          host: hostField.optional().describe("The host whose T3 runs the worker: your own. Default: caller_host when given, else wsl2."),
          caller_host: hostField.optional().describe('The host of the calling thread (wsl2, homelab or laptop). The worker starts there when host is omitted, so a laptop thread needs no host argument.'),
          caller_thread_id: callerThreadId,
          budget_exempt: z
            .boolean()
            .optional()
            .describe('True when the issue is labelled efficiency:orchestrator: passes no_new_slots, refused at gate_only, outside every cap, one budget-exempt slot of either kind running at a time.'),
          labels: z
            .array(z.string())
            .optional()
            .describe('The issue\'s GitHub labels. A live label hold in the directives that matches one of them refuses the start (config#3189). Omitted: no label hold applies.'),
          model: z
            .string()
            .optional()
            .describe('The model the worker runs on (e.g. claude-sonnet-5-5). While a lift_budget_rung override is what lifts the budget rung, a start naming a model outside the override\'s models is refused; leaving it out is accepted.'),
          provider: z
            .string()
            .optional()
            .describe('The provider running the worker (e.g. claude, codex, antigravity). An omitted provider is checked as claude. Refused if that provider is out of routing (a non-Claude provider pace > 1.25, Claude headroom at no_new_slots or above (argus#306), under 10% left, or out_until active) or at its own no_new_slots/gate_only rung, if Claude is at full stop and the start names Claude or no provider, or if a non-Claude provider needs a probe and already runs one probe slot. A non-Claude start is not bounded by the Claude rung or cap (argus#270).'),
          map: issue
            .optional()
            .describe('The map (owner/repo#N) this issue is a child of, as the tick reads it from GitHub. Lets a live budget_lift_scope admit the child by its map; a start with no map is judged by its own issue only.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.slotStart(role, args.issue, args.thread_id, args.host ?? args.caller_host, args.caller_thread_id, args.budget_exempt === true, args.model, args.provider, args.map, args.labels)),
    )
  }

  if (offered('slot_park')) {
    server.registerTool(
      'slot_park',
      {
        title: 'Park a slot',
        description:
          'Park a running slot whose question is now on its issue with needs:owner. The slot stops counting as used; it resumes only after Aquila un-parks it. A slot whose worker waits on a live tool-approval prompt is refused (argus#416): the worker is still resident and resumes on the owner’s answer, so interrupt the thread and let a tick report 0 for the slot before parking.',
        inputSchema: {
          issue,
          note: z.string().optional().describe('What it is waiting on, one line.'),
          pending_approvals: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe(
              'The pendingRequestCount of the worker thread as you read it. Above 0, the worker still waits on an approval prompt and the slot keeps its place under the caps. After you interrupt the thread, pass 0 explicitly to park over a stored count that is now stale; an omitted count does not override the stored one.',
            ),
          caller_thread_id: callerThreadId,
          host: drainHost,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.slotPark(role, args.issue, args.note, args, args.pending_approvals)),
    )
  }

  if (offered('slot_unpark')) {
    server.registerTool(
      'slot_unpark',
      {
        title: 'Un-park a slot',
        description:
          "After relaying the owner's answer and removing needs:owner, mark the parked slot ready. The AFK loop resumes ready slots ahead of new work. Aquila's other slot write is slot_resume_ci.",
        inputSchema: {
          issue,
          note: z.string().optional().describe('The answer relayed, one line.'),
          caller_thread_id: callerThreadId,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => ({ slot: store.slotUnpark(role, args.issue, args.note, args.caller_thread_id) })),
    )
  }

  if (offered('slot_report')) {
    server.registerTool(
      'slot_report',
      {
        title: 'Report on your slot',
        description:
          "Record your outcome on the slot you hold, then send the orchestrator a content-free nudge. The report is the record; the AFK loop verifies it and moves the slot on its next tick.",
        inputSchema: {
          issue,
          thread_id: threadId.describe('Your own thread id; it must be the thread holding the slot.'),
          outcome: z.enum(REPORT_OUTCOMES),
          note: z.string().optional().describe('One line: what happened, or the question you parked on.'),
          pr: z.string().optional().describe('The PR URL, if there is one.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      guarded((args) => {
        return { slot: store.slotReport(role, args) }
      }),
    )
  }

  if (offered('slot_await_ci')) {
    server.registerTool(
      'slot_await_ci',
      {
        title: 'Release your slot while CI runs',
        description:
          "Once your PR is open and its checks have started (or your trunk push is made), call this and end your turn instead of waiting. Your slot becomes awaiting_ci: it counts toward no cap, so the next issue can start, and Aquila watches the checks. When they finish Aquila wakes you in this thread: on green merge your own PR and report; on red fix it here. Refused when awaiting_ci_cap slots (default 3) already wait: keep your slot and wait for the checks as before. ref is the PR URL, the SHA you pushed to the issue's own trunk repo's main, or owner/repo@<40-hex sha> for a push to another repo (one ref per slot: name the last push).",
        inputSchema: {
          issue,
          thread_id: threadId.describe('Your own thread id; it must be the thread holding the slot.'),
          ref: z.string().describe('The PR URL (https://github.com/owner/repo/pull/N), the pushed commit SHA, or owner/repo@<40-hex sha> for a push in another repo. The last push you made: ci_ref shows it.'),
          refs: z
            .array(z.string())
            .max(10)
            .optional()
            .describe('argus/56: the earlier pushes a multi-repo slot waits on, in any order, each in the same formats as ref. slot_list shows them all in ci_refs. Not with merge_on_green.'),
          note: z.string().optional().describe('One line: what is waiting, e.g. "checks started on the PR".'),
          merge_on_green: z
            .boolean()
            .optional()
            .describe(
              'Hand over at PR ready: true with a PR URL as ref records your complete report and the PR, and the merge-on-green watch merges the PR once its checks pass. No report call is needed: end your turn. Refused for a SHA ref.',
            ),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => {
        return { slot: store.slotAwaitCi(role, args) }
      }),
    )
  }

  if (offered('slot_resume_ci')) {
    server.registerTool(
      'slot_resume_ci',
      {
        title: 'Resume an awaiting_ci slot',
        description:
          "When an awaiting_ci slot's checks have finished (green or red), move it back: running if the effective total cap and its host's cap have room, else ready, where it waits for a free slot like an un-parked one. A slot that named a non-Claude provider counts against the directives total cap, not the Claude rung's cut (argus#270). Pressure does not stop it. Returns resumed false and the reason for ready. Pass report_only: true for a green trunk slot that has nothing left to build, only a Resolution to post: it skips the total, effective and host caps and always goes to running (refused unless note starts with \"checks green\"; a red resume stays capped). Then wake the worker in its own thread; run the memory gate first. Never merge the worker's PR.",
        inputSchema: {
          issue,
          note: z.string().optional().describe('The checks result, one line: "checks green" or "checks red: <job>".'),
          report_only: z
            .boolean()
            .optional()
            .describe('true: skip the slot caps for a green resume whose worker only reports. Needs note to start with "checks green".'),
          labels: z
            .array(z.string())
            .optional()
            .describe('The issue\'s GitHub labels. A live label hold in the directives that matches one of them refuses the resume (config#3189). Omitted: no label hold applies.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.slotResumeCi(role, args.issue, args.note, args.report_only === true, args.labels)),
    )
  }

  if (offered('slot_merged')) {
    server.registerTool(
      'slot_merged',
      {
        title: 'Mark a handed-over slot merged',
        description:
          'After a handed-over slot (slot_await_ci with merge_on_green) has merged its PR, move it to merged: it holds no place under any cap and waits only for slot_close, so the tick can verify it and close it. Refused for an awaiting_ci slot that did not hand over (use slot_resume_ci there). A red PR is slot_resume_ci instead: the worker fixes it and hands over again.',
        inputSchema: { issue, note: z.string().optional().describe('One line: the merge, e.g. "merged #9001".') },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => ({ slot: store.slotMerged(role, args.issue, args.note) })),
    )
  }

  if (offered('slot_close')) {
    server.registerTool(
      'slot_close',
      {
        title: 'Close a verified slot',
        description:
          'Close a running or ready slot whose issue is done and verified, freeing it (a ready slot runs nothing, so no cap check applies). verified is the closeout Resolution\'s "Verified:" line with its evidence. Answers with the slot as state "closed" (previous_state, verified, closed_at).',
        inputSchema: { issue, verified: z.string().describe('The "Verified: …" line.'), caller_thread_id: callerThreadId, host: drainHost },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      },
      guarded((args) => store.slotClose(role, args.issue, args.verified, args)),
    )
  }

  if (offered('slot_free')) {
    server.registerTool(
      'slot_free',
      {
        title: 'Free a slot',
        description: 'Release a slot in any state without closing its issue: the worker is gone, the question was withdrawn, or the slot is stale. Answers with the slot as state "freed" (previous_state, reason, freed_at).',
        inputSchema: { issue, reason: z.string().describe('Why, one line.'), caller_thread_id: callerThreadId, host: drainHost },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      },
      guarded((args) => store.slotFree(role, args.issue, args.reason, args)),
    )
  }

  server.registerTool(
    'slot_list',
    {
      title: 'List slots',
      description:
        'Every current slot, oldest first. The default returns compact rows (issue, state, host, thread_id and the PR when there is one); full: true returns every field, including any worker report.',
      inputSchema: {
        state: z.enum(SLOT_STATES).optional(),
        full: z.boolean().optional().describe('Default false: compact rows (issue, state, host, thread_id, pr). true: every field, including the worker report.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    guarded((args) => {
      const slots = store.slotList(role, args.state)
      return { slots: args.full === true ? slots : slots.map(compactSlot) }
    }),
  )

  if (offered('slot_rebuild')) {
    server.registerTool(
      'slot_rebuild',
      {
        title: 'Rebuild slots from GitHub',
        description:
          "Set the slots against what GitHub and T3 show: pass every open issue assigned to the loop or labelled needs:owner (one gh search), and every thread from t3_thread_list. Assigned + needs:owner is parked; assigned with a live worker is running; an answered parked slot is ready. Returns the add/update/remove changes, orphaned issues (assigned, worker gone), unresolved ones (no worker tied to them) and idle workers to nudge. Compare-only unless apply is true: a compare writes nothing. agrees true means the db matches. Aquila can apply only while no AFK thread holds the afk lease (seeding at the cut).",
        inputSchema: {
          issues: z
            .array(
              z.object({
                issue,
                assigned: z.boolean().describe('Assigned to the loop: the public mirror of a slot.'),
                needs_owner: z.boolean().describe('Labelled needs:owner.'),
                claimed_by: threadId.optional().describe("The worker thread in the issue's claim line, if any."),
              }),
            )
            .describe('Every open issue assigned to the loop or labelled needs:owner. A slot whose issue is missing here is removed.'),
          threads: z
            .array(
              z.object({
                thread_id: threadId,
                state: z.enum(THREAD_STATES).describe('running (a turn is active), idle, settled or archived.'),
                issue: issue.optional().describe('The issue the thread works on, when its title or branch names one.'),
              }),
            )
            .describe('Every thread from t3_thread_list, archived ones included. A thread missing here counts as gone.'),
          apply: z.boolean().optional().describe('Write the changes. Default false: compare only. An apply by the afk role needs the afk lease; a compare does not.'),
          caller_thread_id: callerThreadId,
          host: hostField
            .optional()
            .describe("Your host. Pass it whenever two hosts run workers: the other host's slots and their issues are left out of the plan, because its threads are not in your T3 list."),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      },
      guarded((args) => store.slotRebuild(role, { issues: args.issues, threads: args.threads }, args.apply ?? false, args.host, args.caller_thread_id)),
    )
  }

  if (offered('status_tick')) {
    server.registerTool(
      'status_tick',
      {
        title: 'Record a tick',
        description:
          "The last step of a full tick: record what it saw. This is your role's loop status, and the baseline the next tick_gate compares against. Recorded only if your thread holds your role's lease: holds_lease false means you are not the live thread, so end the turn without re-arming.",
        inputSchema: {
          ...tickInput,
          pending_approvals: pendingApprovals,
          full: z.boolean().optional().describe('true: the full reply, the tick result plus every status_read field, as before issue 408. Default false: the short reply (recorded, holds_lease, lease_holder, thread_id, directives_version, pressure_level, slot_cap, errors, notes).'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => {
        const tick = store.statusTick(role, args)
        if (!tick.recorded) return tick
        const status = store.statusRead(role, role === 'direction' ? 'direction' : 'afk')
        return args.full === true ? { ...tick, ...status } : tickReply(tick, status)
      }),
    )
  }

  if (offered('tick_gate')) {
    server.registerTool(
      'tick_gate',
      {
        title: 'Quiet-tick gate',
        description:
          'The first call of every tick. Reports whether anything changed since your last recorded tick: the directives version, the needs:owner set, the effective pressure level (window and weekly ladders), or a slot event by anyone. If nothing changed it records this tick itself (omitted fields carry forward), so re-arm and end the turn. If something changed, run the full checklist and finish with status_tick. If holds_lease is false, your thread does not hold your role lease: nothing was recorded, so end the turn without re-arming.',
        inputSchema: tickInput,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => {
        return store.tickGate(role, args)
      }),
    )
  }

  if (offered('tick_open')) {
    server.registerTool(
      'tick_open',
      {
        title: 'Open a tick',
        description:
          "One call opens a tick (issue 415). It runs tick_gate for your role (on a quiet tick it records the tick itself), then returns the gate result in full, both roles' leases, and the compact slot rows (issue, state, host, thread_id, pr). A direction token also gets the open children and the outage state, which only it can read; an afk token gets no ledger fields. The other role's gate is not in the reply: its inputs come from that role's own tick. A refusal is an error with its full message. On a quiet tick this is the only loop-state call needed.",
        inputSchema: tickInput,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => {
        const gate = store.tickGate(role, args)
        const leases = store.leaseRead(role).leases
        const slots = store.slotList(role).map(compactSlot)
        if (role !== 'direction') return { ...gate, leases, slots }
        const ledger = store.ledgerRead(role)
        return { ...gate, leases, slots, children: ledger.children, outage: ledger.outage }
      }),
    )
  }

  server.registerTool(
    'status_read',
    {
      title: 'Read loop status',
      description:
        "A role's loop status from its last tick: thread, directives version, slots used and free, errors, notes (the hold and wait lines, kept apart from errors), pressure (the effective level, the weekly figures, burn and allowance per day, the weekly pace that sets the budget rung, the rung with whether hysteresis holds it and whether the projected week end released it, that projection, the burn ratio as information, the effective slot cap, and per-provider usage in providers), per-host slots used and cap, status_card (the last card figures written by Ops Manager for the hub, or null), and liveness (last tick against the cadence; 2 missed ticks is stalled).",
      inputSchema: { role: z.enum(['afk', 'direction']).optional().describe('Whose status. Defaults to afk.') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    guarded((args) => store.statusRead(role, args.role)),
  )

  const leaseRole = z.enum(['afk', 'direction']).describe("Whose lease: the AFK loop's or Aquila's.")
  const fromThread = z.string().describe('The thread retiring from the lease (its current holder).')
  const scheduleDeleted = z
    .boolean()
    .optional()
    .describe("true once the retiring thread's schedule_task is deleted. Required whenever the lease is held: retire first.")

  if (offered('lease_read')) {
    server.registerTool(
      'lease_read',
      {
        title: 'Read the leases',
        description: "Which thread holds each orchestrator role's lease, and since when. Only the holder's ticks count.",
        inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      guarded(() => store.leaseRead(role)),
    )
  }

  if (offered('lease_move')) {
    server.registerTool(
      'lease_move',
      {
        title: 'Move a lease',
        description:
          "Give a role's lease to a thread. An unheld lease is taken directly. A held one moves only in the retire-first order: delete the old thread's schedule_task, move the lease here naming the old holder, settle the old thread, then boot the successor.",
        inputSchema: {
          role: leaseRole,
          to_thread_id: threadId.describe('The thread taking the lease.'),
          from_thread_id: fromThread.optional().describe('The current holder. Required when the lease is held.'),
          old_schedule_task_deleted: scheduleDeleted,
          host: hostField.optional().describe("The host the thread taking the lease runs on. Recorded as the lease's primary_host, so a later new thread on that host can lease_reclaim it."),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.leaseMove(role, args)),
    )
  }

  if (offered('lease_release')) {
    server.registerTool(
      'lease_release',
      {
        title: 'Release a lease',
        description:
          "Rollback: stop a role's thread. Delete its schedule_task, release its lease here, then settle it. No tick for that role counts until the next lease_move.",
        inputSchema: { role: leaseRole, from_thread_id: fromThread, old_schedule_task_deleted: scheduleDeleted },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      },
      guarded((args) => store.leaseRelease(role, args)),
    )
  }

  const handover = {
    role: leaseRole,
    to_thread_id: threadId.describe('The thread taking the lease.'),
    from_thread_id: z.string().describe('The current holder.'),
  }

  if (offered('lease_failover')) {
    server.registerTool(
      'lease_failover',
      {
        title: 'Fail a lease over to a standby',
        description:
          "A homelab standby takes a role's lease while its holder is stalled (2+ missed ticks: its host is offline and cannot retire first). Refused while the holder is alive or only late. The primary is kept, so the primary takes it back with lease_reclaim. The afk role may fail over only the afk lease. When LOOP_STATE_REQUIRE_FAILOVER_OVERRIDE is on (argus#228), refused unless a live allow_lease_failover override is on the directives record: the homelab owner chat takeover replaces lease failover then.",
        inputSchema: handover,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.leaseFailover(role, args)),
    )
  }

  if (offered('lease_reclaim')) {
    server.registerTool(
      'lease_reclaim',
      {
        title: 'Reclaim a lease from a standby',
        description:
          "The primary takes its failed-over lease back from the standby, at any time once it is back. Refused for any thread but the lease's recorded primary, unless the caller passes host equal to the lease's primary_host (WSL2's primary changes thread id often): that new thread takes the lease and becomes the primary. The standby's next tick sees holds_lease false and drains.",
        inputSchema: {
          ...handover,
          host: hostField.optional().describe("The host the reclaiming thread runs on. A thread other than the recorded primary succeeds when this is the lease's primary_host, and becomes the primary."),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.leaseReclaim(role, args)),
    )
  }

  if (offered('child_start')) {
    server.registerTool(
      'child_start',
      {
        title: 'Record a child you started',
        description: 'Put a thread you launched or delegated in your ledger. Each tick re-verifies the open children and closes the done ones.',
        inputSchema: {
          thread_id: threadId.describe('The child thread.'),
          purpose: z.string().describe('What it is for, one line. A purpose naming research is refused while a live lane_holds child override is in the directives.'),
          issue: issue.optional(),
          owner_exception: issue.optional().describe('The owner exception for a held research child: the child\'s own issue, the one entry that lets it start through a live lane_holds child override.'),
          caller_thread_id: callerThreadId,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.childStart(role, args)),
    )
  }

  if (offered('child_close')) {
    server.registerTool(
      'child_close',
      {
        title: 'Close a child',
        description: 'Close a ledger child after verifying its outcome yourself.',
        inputSchema: {
          thread_id: threadId.describe('The child thread.'),
          outcome: z.enum(CHILD_OUTCOMES),
          note: z.string().optional().describe('The evidence or what happened, one line.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.childClose(role, args)),
    )
  }

  if (offered('owner_turn')) {
    server.registerTool(
      'owner_turn',
      {
        title: 'Record an owner turn',
        description:
          'Call at the start of every owner turn (never on a tick). Sets last_owner_turn, so the owner counts as present for 30 minutes, and returns the "since you left" record once, to lead with. Pass stepping_away when the owner says they are stepping away: away starts at once.',
        inputSchema: {
          stepping_away: z.boolean().optional(),
          caller_thread_id: z
            .string()
            .optional()
            .describe(
              'Your own T3 thread id. An owner turn counts only from the thread holding the direction lease: any other thread is refused, naming the holder. Always pass it; a call without it is accepted with a warning for now and will be refused in a later release.',
            ),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.ownerTurn(role, args)),
    )
  }

  if (offered('owner_thread_set')) {
    server.registerTool(
      'owner_thread_set',
      {
        title: 'Register the owner chat',
        description:
          "Register the owner chat of a host (argus#54), for the split tick: the tick thread holds the direction lease and this thread is the owner's, so the owner chat can call owner_turn for presence while it holds nothing. Refused unless your thread holds the direction lease and the owner is present (owner_turn within the last 30 minutes, not stepped away), or your thread is that host's current owner chat and its own owner_turn was within the last 30 minutes (argus#71: a self-handover. The owner starts the new chat, the new chat asks the old one, and the old one calls this naming the new chat as thread_id), or failover: true for host homelab (argus#228: the failover script registers the homelab chat once the direction holder has been silent 20 minutes with no fresh wake outstanding; no owner presence is required then). One thread per host: a new call replaces the host's, and a replacement starts with no owner_turn of its own. lease_move, lease_release, lease_failover and lease_reclaim leave it alone; lease_read shows it as owner_threads. A registered owner thread is refused on every other write but directives_set (argus#70), relay_append (argus#228) and this one for its own host, naming the lease holder.",
        inputSchema: {
          host: hostField.describe("The host whose owner chat this is: wsl2, homelab or laptop."),
          thread_id: threadId.describe("The owner chat's T3 thread id."),
          caller_thread_id: z.string().describe('Your own T3 thread id. Required: the direction lease is checked against it.'),
          failover: z
            .boolean()
            .optional()
            .describe('argus#228: true only from the failover script registering the homelab owner chat while the direction holder is silent 20 minutes. Homelab only; refused otherwise.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      guarded((args) => {
        return store.ownerThreadSet(role, args)
      }),
    )
  }

  if (offered('away_note')) {
    server.registerTool(
      'away_note',
      {
        title: 'Add to "since you left"',
        description: 'Record something done or seen while the owner is away. The owner gets it once, on their next turn.',
        inputSchema: { text: z.string().describe('One line.'), issue: issue.optional(), caller_thread_id: callerThreadId },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.awayNote(role, args)),
    )
  }

  if (offered('relay_append')) {
    server.registerTool(
      'relay_append',
      {
        title: 'Append to the relay queue',
        description:
          "Queue one line for the WSL2 tick to act on (argus#228): the homelab owner chat leaves decisions and orders here while WSL2 is away, and the tick reads and drains them on return. The direction lease holder may append, and so may a registered owner chat (owner_thread_set); any other direction thread is refused, naming the holder. Always pass caller_thread_id (your own thread id). An append is a loop event, so the tick gates report it.",
        inputSchema: {
          text: z.string().describe('One line for the returning tick: the decision or order, in the owner\'s words where it matters.'),
          issue: issue.optional().describe('The issue the line concerns, when there is one.'),
          caller_thread_id: z.string().describe('Your own T3 thread id. Required: checked against the direction lease (or the owner-thread registry).'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.relayAppend(role, args)),
    )
  }

  if (offered('ruling_record')) {
    server.registerTool(
      'ruling_record',
      {
        title: 'Record an owner ruling',
        description:
          'Keep one past owner ruling so a later question can be answered by ruling_lookup (argus#409). scope is an issue (owner/repo#N), a repo (owner/repo) or global. source_link is the https link to where the owner decided (a comment or directive); recording a source already held changes nothing. supersedes names the ruling this one replaces. expires_at and re_raise_condition say when it stops applying and when to ask again. A ruling is a summary and a link: never a secret, and never a one-time approval of a live command.',
        inputSchema: {
          scope: z
            .object({
              kind: z.enum(['issue', 'repo', 'global']),
              value: z.string().optional().describe('The issue (owner/repo#N) or repo (owner/repo). Omitted for global.'),
            })
            .describe('What the ruling covers.'),
          question: z.string().describe('The question as it was asked, in one line (200 characters at most).'),
          ruling: z.string().describe('The ruling in the owner\'s terms, a short summary (300 characters at most).'),
          source_link: z.string().describe('The https link to the owner\'s decision.'),
          decided_at: z.string().optional().describe('When the owner decided, ISO 8601. Default: now.'),
          expires_at: z.string().optional().describe('When the ruling stops applying, ISO 8601. Omitted never expires.'),
          re_raise_condition: z.string().optional().describe('When to raise the question again instead of applying this ruling.'),
          supersedes: z.number().int().min(1).optional().describe('The id of the ruling this one replaces.'),
          caller_thread_id: callerThreadId,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      guarded((args) => store.rulingRecord(role, args)),
    )
  }

  if (offered('ruling_import')) {
    server.registerTool(
      'ruling_import',
      {
        title: 'Import settled owner rulings',
        description:
          'Record a batch of settled owner rulings (issue 456). Pass the entries of a rulings file, one object per line parsed to an object. Each entry with action "record" takes the same checks as ruling_record; other actions are skipped. A source already held is unchanged, so importing the same file twice records nothing. A refused entry is listed by its index and the rest still import. Never a secret, never a one-time approval of a live command.',
        inputSchema: {
          entries: z
            .array(z.record(z.string(), z.unknown()))
            .max(500)
            .describe('The rulings file, one object per entry: action, scope, question, ruling, source_link and the optional ruling_record fields.'),
          caller_thread_id: callerThreadId,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      guarded((args) => store.rulingImport(role, args)),
    )
  }

  if (offered('ruling_lookup')) {
    server.registerTool(
      'ruling_lookup',
      {
        title: 'Look up owner rulings',
        description:
          'Has this been decided? Searches the current owner rulings (never expired or superseded) by issue, repo and/or a free-text query (argus#409). Returns at most 3 matches, each marked exact or similar, in 800 characters (the first match is always returned; omitted counts the matches dropped to fit); conflict is true when two current rulings on one question disagree. No match returns status no_match, which is not an error. A lookup informs only: it grants no approval.',
        inputSchema: {
          issue: issue.optional().describe('An issue (owner/repo#N): its own rulings and its repo\'s.'),
          repo: z.string().optional().describe('A repo (owner/repo): its rulings.'),
          query: z.string().optional().describe('Free text: the question in your own words.'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      guarded((args) => store.rulingLookup(role, args)),
    )
  }

  if (offered('relay_read')) {
    server.registerTool(
      'relay_read',
      {
        title: 'Read the relay queue',
        description:
          'The pending relay lines, oldest first (argus#228). Reading drains nothing: drain with relay_drain only after acting on a line, so a tick that stops in between leaves it for the next one.',
        inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      guarded(() => store.relayRead(role)),
    )
  }

  if (offered('relay_drain')) {
    server.registerTool(
      'relay_drain',
      {
        title: 'Drain relay lines',
        description:
          'Mark relay lines you have acted on as drained (argus#228). Omit ids to drain every pending line, or name the ids you acted on. Only the holder of your role\'s lease may drain, naming itself as caller_thread_id: the owner chat cannot empty the queue before the WSL2 tick sees it. Returns the drained ids.',
        inputSchema: {
          ids: z.array(z.number().int().min(1)).optional().describe('The entry ids to drain. Omitted drains all pending. Unknown or already-drained ids drain nothing.'),
          caller_thread_id: z.string().describe('Your own T3 thread id. Required: checked against your role\'s lease.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.relayDrain(role, args)),
    )
  }

  if (offered('outage_observe')) {
    server.registerTool(
      'outage_observe',
      {
        title: 'Observe AFK loop stall state',
        description:
          'Each tick, say whether the AFK loop is stalled (2 missed ticks, db unreachable, lease conflict). notify is "outage" once per outage and "recovery" once when it ends; push only then.',
        inputSchema: {
          stalled: z.boolean(),
          reason: z.string().optional().describe('Why it is stalled, one line. Required when stalled.'),
          caller_thread_id: callerThreadId,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => store.outageObserve(role, args)),
    )
  }

  if (offered('ledger_read')) {
    server.registerTool(
      'ledger_read',
      {
        title: 'Read your ledger',
        description: 'Owner presence and last_owner_turn, open children, the pending "since you left" record, and any open stall outage.',
        inputSchema: { include_closed: z.boolean().optional().describe('Include closed children too.') },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      guarded((args) => store.ledgerRead(role, args)),
    )
  }

  if (offered('directives_read')) {
    server.registerTool(
      'directives_read',
      {
        title: 'Read the AFK directives',
        description:
          "The AFK loop's standing orders (caps, holds, ordering, overrides) as the owner last set them: the current version with who set it, when and why, and the record. Pass version for an older one, history for the summary of every version, newest first. directives is null until one is set.",
        inputSchema: {
          version: z.number().int().min(1).optional().describe('An older version. Defaults to the current one.'),
          history: z.boolean().optional().describe('Also list every version (version, when, by whom, source, reason), newest first.'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      },
      guarded((args) => store.directivesRead(role, args)),
    )
  }

  if (offered('directives_set')) {
    server.registerTool(
      'directives_set',
      {
        title: 'Set the AFK directives',
        description:
          "Record a new version of the AFK directives, as the owner told you in this turn. Refused unless expected_version is the version you last read and either your thread holds the direction lease with the owner present (owner_turn within the last 30 minutes, not stepped away), or your thread is the host's registered owner chat (owner_thread_set) and its own owner_turn was within the last 30 minutes (argus#70: the owner chat sets the directives itself, with no relay; give a reason that quotes the owner). A schema error comes back to the caller listing every problem, so correct it and call again while the owner is present. Send either record (the whole record: the file's front matter without version) or patch (only the keys that change, applied to the current version, which expected_version must name); the server numbers the result and keeps every earlier version. Prefer patch for a change to one or a few keys: copying the whole record by hand is how an unrelated key gets dropped (argus#75). A patch is refused when it names a key twice, unsets or removes from a key that is not there, removes an entry that is not listed, or changes nothing. The answer carries changes, a key-by-key diff against the previous version (list keys show list_added and list_removed): check it against what the owner asked before ending the turn. An invalid record or patch is refused with every problem listed. host_gates.<wsl2|homelab|laptop> takes max_load, max_io_pressure, max_memory_pressure, max_disk_percent and quiet_window, a string HH:MM-HH:MM in Sydney time (start and end differ, start after end spans midnight); quiet_window is a host_gates key only, never top-level or an override, and the server stores it without applying it to slot_start.",
        inputSchema: {
          record: z.record(z.string(), z.unknown()).optional().describe('The full directives record: cadence_minutes, max_slots, repo_holds, take_next and ordering, plus any optional keys. No version. Send this or patch, not both.'),
          patch: z
            .object({
              set: z.record(z.string(), z.unknown()).optional().describe('Keys to set or replace, key to its whole new value.'),
              unset: z.array(z.string()).optional().describe('Keys to remove from the record.'),
              add: z.record(z.string(), z.array(z.unknown())).optional().describe('Entries to append to a list key (created when absent); an entry already listed is skipped. e.g. {"budget_exempt_issues": ["deanjstone-hl/atto#16"]}.'),
              remove: z.record(z.string(), z.array(z.unknown())).optional().describe('Entries to remove from a list key; an entry not listed is refused.'),
            })
            .optional()
            .describe('The keys that change, applied to the current version. A key takes one of set, unset or add/remove. Send this or record, not both.'),
          reason: z.string().describe("Why, one line: the owner's order in their words, with the time."),
          expected_version: z.number().int().min(0).describe('The current version you read from directives_read; 0 when none has been set.'),
          caller_thread_id: z.string().describe('Your own T3 thread id. Required: the direction lease is checked against it.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      },
      guarded((args) => {
        return store.directivesSet(role, args)
      }),
    )
  }

  return server
}
