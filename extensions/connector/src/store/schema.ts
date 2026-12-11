/**
 * Frozen config contract (connector phase-1 spec sections 4.1 and 10.2). config.json holds no
 * secrets. Builders B and C import these; changes go through the core owner first.
 */
import type { ChatKey, Exposure, ThreadRef, UserKey } from "../core/types.ts"

export type ResponseMode = "respond" | "record"
export interface ResponsePolicy {
  /** record = collect only, never respond. */
  mode: ResponseMode
  /** Whose messages can trigger a turn. */
  who: "all" | "allowlist"
  /** Whether a new thread needs an @ of the bot. */
  trigger: "mention" | "any"
}

/** The five presets the UI offers; `mention-only` is the group default (anyone who @s the bot; approvals still need an approver). */
export const POLICY_PRESETS = {
  "respond-all": { mode: "respond", who: "all", trigger: "any" },
  allowlist: { mode: "respond", who: "allowlist", trigger: "any" },
  "mention-only": { mode: "respond", who: "all", trigger: "mention" },
  "allowlist-mention": { mode: "respond", who: "allowlist", trigger: "mention" },
  "record-only": { mode: "record", who: "allowlist", trigger: "mention" },
} as const satisfies Record<string, ResponsePolicy>
export type PolicyPreset = keyof typeof POLICY_PRESETS

/** The preset a policy equals, if any (record mode always reads as record-only). */
export function presetOf(policy: ResponsePolicy): PolicyPreset | undefined {
  if (policy.mode === "record") return "record-only"
  for (const [name, preset] of Object.entries(POLICY_PRESETS)) {
    if (preset.mode === policy.mode && preset.who === policy.who && preset.trigger === policy.trigger)
      return name as PolicyPreset
  }
  return undefined
}

export interface LarkPlatformConfig {
  enabled: boolean
  /** cli_ + 16 hex */
  appId: string
  /** Decides the domain: open.feishu.cn / open.larksuite.com */
  brand: "feishu" | "lark"
  botName?: string
  botOpenId?: string
  /** What the user asked for; whether the permission is there is probed by the hub. */
  collectGroupMessages: boolean
}
export interface ChatOverride {
  name?: string
  policy?: ResponsePolicy
  cwd?: string
  exposure?: Exposure
  muted?: boolean
}
export interface ConnectorConfig {
  version: 1
  /** +1 on every write; config.patch carries it as an optimistic lock. */
  rev: number
  platforms: { lark?: LarkPlatformConfig }
  defaults: {
    /** Absolute path that must exist. */
    cwd: string
    exposure: Exposure
    dm: ResponsePolicy
    group: ResponsePolicy
  }
  chats: Record<ChatKey, ChatOverride>
  owner?: UserKey
  allowFrom: UserKey[]
  approvers: UserKey[]
  /** Pairing requests from people not on the allowlist. */
  pending: { code: string; user: UserKey; name?: string; at: number }[]
  homeChannel?: ThreadRef
  sessions: {
    maxChildren: number
    idleMinutes: number
    approvalTimeoutMinutes: number
    /** Child -m; unset uses the user's settings. */
    model?: string
  }
}

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T
/** A deep-merged partial object; arrays are replaced whole. `null` deletes an optional key. */
export type ConfigPatch = DeepPartial<Omit<ConnectorConfig, "version" | "rev">>

export function defaultConfig(cwd: string): ConnectorConfig {
  return {
    version: 1,
    rev: 0,
    platforms: {},
    defaults: {
      cwd,
      exposure: "summary",
      dm: { mode: "respond", who: "allowlist", trigger: "any" },
      group: { ...POLICY_PRESETS["mention-only"] },
    },
    chats: {},
    allowFrom: [],
    approvers: [],
    pending: [],
    sessions: { maxChildren: 4, idleMinutes: 15, approvalTimeoutMinutes: 30 },
  }
}

const EXPOSURES = ["summary", "full", "link-only"]
const USER_KEY = /^[a-z][a-z0-9-]*:\S+$/
const APP_ID = /^cli_[0-9a-fA-F]{16}$/

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function isAbsolute(p: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(p)
}

function checkPolicy(value: unknown, where: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${where} must be an object`)
    return
  }
  if (value.mode !== "respond" && value.mode !== "record")
    errors.push(`${where}.mode must be respond or record`)
  if (value.who !== "all" && value.who !== "allowlist") errors.push(`${where}.who must be all or allowlist`)
  if (value.trigger !== "mention" && value.trigger !== "any")
    errors.push(`${where}.trigger must be mention or any`)
}

function checkUsers(value: unknown, where: string, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push(`${where} must be an array`)
    return
  }
  value.forEach((user, i) => {
    if (typeof user !== "string" || !USER_KEY.test(user))
      errors.push(`${where}[${i}] must be a user key like lark:ou_xxx`)
  })
}

function positiveInt(value: unknown, where: string, errors: string[], max: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max)
    errors.push(`${where} must be an integer from 1 to ${max}`)
}

/**
 * Checks shape and ranges. It does not check that directories exist: the hub and the UI do,
 * since a config written on another machine (or before a drive was mounted) still loads.
 */
export function validateConfig(
  value: unknown,
): { ok: true; config: ConnectorConfig } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (!isObject(value)) return { ok: false, errors: ["config must be an object"] }
  if (value.version !== 1) errors.push("version must be 1")
  if (typeof value.rev !== "number" || !Number.isInteger(value.rev) || value.rev < 0)
    errors.push("rev must be a nonnegative integer")

  if (!isObject(value.platforms)) errors.push("platforms must be an object")
  else if (value.platforms.lark !== undefined) {
    const lark = value.platforms.lark
    if (!isObject(lark)) errors.push("platforms.lark must be an object")
    else {
      if (typeof lark.enabled !== "boolean") errors.push("platforms.lark.enabled must be a boolean")
      if (typeof lark.appId !== "string" || !APP_ID.test(lark.appId))
        errors.push("platforms.lark.appId must look like cli_ followed by 16 hex digits")
      if (lark.brand !== "feishu" && lark.brand !== "lark")
        errors.push("platforms.lark.brand must be feishu or lark")
      if (typeof lark.collectGroupMessages !== "boolean")
        errors.push("platforms.lark.collectGroupMessages must be a boolean")
      for (const key of ["botName", "botOpenId"] as const)
        if (lark[key] !== undefined && typeof lark[key] !== "string")
          errors.push(`platforms.lark.${key} must be a string`)
    }
  }

  if (!isObject(value.defaults)) errors.push("defaults must be an object")
  else {
    const d = value.defaults
    if (typeof d.cwd !== "string" || !isAbsolute(d.cwd)) errors.push("defaults.cwd must be an absolute path")
    if (!EXPOSURES.includes(d.exposure as string))
      errors.push("defaults.exposure must be summary, full or link-only")
    checkPolicy(d.dm, "defaults.dm", errors)
    checkPolicy(d.group, "defaults.group", errors)
  }

  if (!isObject(value.chats)) errors.push("chats must be an object")
  else {
    for (const [key, chat] of Object.entries(value.chats)) {
      const where = `chats[${JSON.stringify(key)}]`
      if (!isObject(chat)) {
        errors.push(`${where} must be an object`)
        continue
      }
      if (chat.name !== undefined && typeof chat.name !== "string")
        errors.push(`${where}.name must be a string`)
      if (chat.policy !== undefined) checkPolicy(chat.policy, `${where}.policy`, errors)
      if (chat.cwd !== undefined && (typeof chat.cwd !== "string" || !isAbsolute(chat.cwd)))
        errors.push(`${where}.cwd must be an absolute path`)
      if (chat.exposure !== undefined && !EXPOSURES.includes(chat.exposure as string))
        errors.push(`${where}.exposure must be summary, full or link-only`)
      if (chat.muted !== undefined && typeof chat.muted !== "boolean")
        errors.push(`${where}.muted must be a boolean`)
    }
  }

  if (value.owner !== undefined && (typeof value.owner !== "string" || !USER_KEY.test(value.owner)))
    errors.push("owner must be a user key like lark:ou_xxx")
  checkUsers(value.allowFrom, "allowFrom", errors)
  checkUsers(value.approvers, "approvers", errors)
  if (!Array.isArray(value.pending)) errors.push("pending must be an array")
  else
    value.pending.forEach((p, i) => {
      if (
        !isObject(p) ||
        typeof p.code !== "string" ||
        typeof p.user !== "string" ||
        typeof p.at !== "number" ||
        (p.name !== undefined && typeof p.name !== "string")
      )
        errors.push(`pending[${i}] must be {code, user, name?, at}`)
    })
  if (value.homeChannel !== undefined && typeof value.homeChannel !== "string")
    errors.push("homeChannel must be a string")

  if (!isObject(value.sessions)) errors.push("sessions must be an object")
  else {
    const s = value.sessions
    positiveInt(s.maxChildren, "sessions.maxChildren", errors, 64)
    positiveInt(s.idleMinutes, "sessions.idleMinutes", errors, 7 * 24 * 60)
    positiveInt(s.approvalTimeoutMinutes, "sessions.approvalTimeoutMinutes", errors, 24 * 60)
    if (s.model !== undefined && (typeof s.model !== "string" || !s.model.trim()))
      errors.push("sessions.model must be a nonempty string")
  }

  if (errors.length) return { ok: false, errors }
  return { ok: true, config: value as unknown as ConnectorConfig }
}
