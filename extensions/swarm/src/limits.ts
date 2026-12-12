import type { Budget } from "@amira/api"
import type { MemberWorkflowSettings } from "./workflows.ts"

/** The guardrails of one swarm. A count limit left out means no limit. */
export interface SwarmLimits {
  /** Messages one member may send in all. */
  maxMessagesPerMember?: number
  /** Messages the members may send in all (the user's and the commander's do not count). */
  maxMessages?: number
  /** Turns each member runs at most; it ends after its last one. */
  maxTurnsPerMember?: number
  /**
   * Rounds (every live member ending a turn once, on average) with messages but without any
   * blackboard change or finished part, after which the swarm pauses and asks the user.
   */
  noProgressRounds: number
  /** Messages two members may exchange back and forth while neither writes to the blackboard. */
  maxPairExchanges: number
  /** Members working at once; the agent tree's own limit still applies. */
  maxConcurrent?: number
  /**
   * Tokens and cost the whole swarm's agents may spend (cut to what the tree has left). The
   * commander's own turns, answering members, are the main session's and not counted here.
   */
  budget?: Budget
}

/** No count limits by default; the stall checks still pause or redirect a swarm going nowhere. */
export const DEFAULT_LIMITS: SwarmLimits = {
  noProgressRounds: 3,
  maxPairExchanges: 8,
}

/** The extension's settings: `extensions.swarm` in settings.json. */
export interface SwarmSettings {
  /**
   * How a swarm starts: "mode" (the default) skips confirmation only in permission mode
   * "auto"; "ask" confirms every start; "always" starts without asking; "never" starts none.
   * Older settings read as: "explicit" is "ask", and `confirm: false` turns "ask" into "always".
   */
  enabled: "mode" | "ask" | "always" | "never"
  /** Most members a swarm may have; no limit when left out. */
  maxMembers?: number
  limits: SwarmLimits
  /** Optional workflow.runner integration; pending starts count against both limits. */
  memberWorkflows: MemberWorkflowSettings
  /**
   * How members' non-urgent messages to the commander are delivered: collected and sent together
   * after `maxWaitMs`, or flushed at once by an urgent message or the swarm's end. Off delivers
   * every message at once, as before.
   */
  commanderDigest: { enabled: boolean; maxWaitMs: number }
}

const positive = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : undefined

/** Reads `extensions.swarm`; values that do not fit are reported and ignored. */
export function readSettings(raw: unknown, report: (problem: string) => void = () => {}): SwarmSettings {
  const s = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const out: SwarmSettings = {
    enabled: s.confirm === false ? "always" : s.confirm === true ? "ask" : "mode",
    limits: { ...DEFAULT_LIMITS },
    memberWorkflows: { enabled: true, maxRunning: 3, maxPerMember: 1 },
    commanderDigest: { enabled: true, maxWaitMs: 300_000 },
  }
  if (s.enabled !== undefined) {
    if (s.enabled === "mode" || s.enabled === "ask" || s.enabled === "always" || s.enabled === "never")
      out.enabled = s.enabled
    else if (s.enabled === "explicit") out.enabled = "ask"
    else report('"extensions.swarm.enabled" must be "mode", "ask", "always" or "never"')
  }
  // The older `confirm` setting: false skipped the confirmation, which "always" does now.
  if (s.confirm !== undefined) {
    if (typeof s.confirm !== "boolean") report('"extensions.swarm.confirm" must be true or false')
    else if (!s.confirm && out.enabled === "ask") out.enabled = "always"
  }
  if (s.maxMembers !== undefined) {
    const n = positive(s.maxMembers)
    if (n && n >= 2) out.maxMembers = n
    else report('"extensions.swarm.maxMembers" must be a whole number of at least 2')
  }
  const limits = s.limits && typeof s.limits === "object" ? (s.limits as Record<string, unknown>) : {}
  if (s.limits !== undefined && !(s.limits && typeof s.limits === "object"))
    report('"extensions.swarm.limits" must be an object')
  for (const key of [
    "maxMessagesPerMember",
    "maxMessages",
    "maxTurnsPerMember",
    "noProgressRounds",
    "maxPairExchanges",
    "maxConcurrent",
  ] as const) {
    if (limits[key] === undefined) continue
    const n = positive(limits[key])
    if (n) out.limits[key] = n
    else report(`"extensions.swarm.limits.${key}" must be a whole number of at least 1`)
  }
  if (s.memberWorkflows !== undefined) {
    const w = s.memberWorkflows
    if (!w || typeof w !== "object" || Array.isArray(w)) {
      report('"extensions.swarm.memberWorkflows" must be an object')
    } else {
      const values = w as Record<string, unknown>
      if (values.enabled !== undefined) {
        if (typeof values.enabled === "boolean") out.memberWorkflows.enabled = values.enabled
        else report('"extensions.swarm.memberWorkflows.enabled" must be true or false')
      }
      for (const key of ["maxRunning", "maxPerMember"] as const) {
        if (values[key] === undefined) continue
        const n = positive(values[key])
        if (n) out.memberWorkflows[key] = n
        else report(`"extensions.swarm.memberWorkflows.${key}" must be a whole number of at least 1`)
      }
    }
  }
  if (s.commanderDigest !== undefined) {
    const d = s.commanderDigest
    if (d === false || d === true || (d && typeof d === "object" && !Array.isArray(d))) {
      const values = d && typeof d === "object" ? (d as Record<string, unknown>) : {}
      if (d === false || values.enabled === false) out.commanderDigest.enabled = false
      else if (values.enabled !== undefined && typeof values.enabled !== "boolean")
        report('"extensions.swarm.commanderDigest.enabled" must be true or false')
      const seconds = positive(values.maxWaitSeconds)
      if (values.maxWaitSeconds !== undefined && !seconds)
        report('"extensions.swarm.commanderDigest.maxWaitSeconds" must be a whole number of at least 1')
      // setTimeout overflows/wraps past 2^31-1 ms; clamp so a huge wait still means "at the end".
      if (seconds) out.commanderDigest.maxWaitMs = Math.min(seconds * 1000, 2_147_483_647)
    } else {
      report('"extensions.swarm.commanderDigest" must be true, false or an object with "maxWaitSeconds"')
    }
  }
  const budget = limits.budget
  if (budget !== undefined) {
    const b = budget && typeof budget === "object" ? (budget as Record<string, unknown>) : undefined
    const tokens = positive(b?.tokens)
    const cost = typeof b?.costUsd === "number" && b.costUsd > 0 ? b.costUsd : undefined
    if (tokens || cost)
      out.limits.budget = { ...(tokens ? { tokens } : {}), ...(cost ? { costUsd: cost } : {}) }
    else report('"extensions.swarm.limits.budget" needs "tokens" or "costUsd"')
  }
  return out
}

/** Limits a start asks for, over the settings: each may only be lowered. */
export function withOverrides(base: SwarmLimits, asked: Record<string, unknown> | undefined): SwarmLimits {
  const out = { ...base }
  if (!asked) return out
  const map = {
    max_messages: "maxMessages",
    max_messages_per_member: "maxMessagesPerMember",
    max_turns_per_member: "maxTurnsPerMember",
  } as const
  for (const [param, key] of Object.entries(map)) {
    const n = positive(asked[param])
    if (n) out[key] = Math.min(out[key] ?? n, n)
  }
  return out
}
