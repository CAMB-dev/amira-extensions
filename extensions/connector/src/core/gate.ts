import { createHash, randomInt } from "node:crypto"
import type { ConfigSource } from "../store/config.ts"
import type { ConnectorConfig, ResponsePolicy } from "../store/schema.ts"
import type { PendingApproval } from "./approvals.ts"
import type { Clock } from "./clock.ts"
import { realClock } from "./clock.ts"
import { chatOf, userKey } from "./thread-ref.ts"
import type { ChatKey, ChatType, Exposure, Identity, InboundMessage, UserKey } from "./types.ts"

export interface GateDecision {
  /** Store it in the collected-messages log (all group messages; DMs from allowed people). */
  record: boolean
  /** Hand it to the Router to start or continue a session. */
  respond: boolean
  /** Why it does not respond, for logs and status. */
  reason?: "not_allowlisted" | "needs_mention" | "record_only" | "muted" | "stale" | "bot" | "self"
  /** Someone not on the allowlist wrote a DM: answer with a pairing code. */
  pairing?: boolean
}

export interface Gate {
  onMessage(e: InboundMessage, threadActive: boolean, threadMuted?: boolean): GateDecision
  canApprove(user: UserKey, approval: PendingApproval): boolean
  isAllowed(user: UserKey): boolean
}

/** Messages older than hub start minus this are from while the hub was offline. */
export const STALE_GRACE_MS = 120_000
/**
 * Messages this old when they arrive were redelivered after the connection was down (the hub
 * kept running). Wider than STALE_GRACE_MS: it compares Feishu's clock with ours on every
 * message, not only around start, so a few minutes of clock skew must not make everything stale.
 */
export const LATE_GRACE_MS = 10 * 60_000
export const CLAIM_TTL_MS = 60 * 60_000
export const PAIR_TTL_MS = 60 * 60_000
export const PAIR_REPEAT_MS = 10 * 60_000
export const MAX_PENDING_PAIRS = 20
/** Wrong claim codes accepted before the current claim code is voided. */
export const MAX_CLAIM_ATTEMPTS = 10

export interface GateOptions {
  config: ConfigSource
  /** The bot itself, by platform: its own messages are never recorded. */
  botIdentities?: () => Identity[]
  /** When the hub started; messages from before it, or arriving late, are stale (minus a grace). */
  startedAt: number
  clock?: Clock
}

export type PairEntry = ConnectorConfig["pending"][number]

/** The owner claim code: 6 random digits and 2 check digits, e.g. "482193-07". */
export function makeClaimCode(digits = String(randomInt(0, 1_000_000)).padStart(6, "0")): string {
  return `${digits}-${claimCheck(digits)}`
}
function claimCheck(digits: string): string {
  let sum = 0
  for (let i = 0; i < digits.length; i++) sum += Number(digits[i]) * (i + 3)
  return String(sum % 97).padStart(2, "0")
}
/** "482193-07", "48219307", " 482193 07 " → "482193-07"; undefined when it is not a valid code. */
export function normalizeClaimCode(text: string): string | undefined {
  const m = /^\s*(\d{6})[\s-]?(\d{2})\s*$/.exec(text)
  if (!m || claimCheck(m[1]!) !== m[2]) return undefined
  return `${m[1]}-${m[2]}`
}
/** Looks like a claim attempt (right shape, checksum not considered). */
function looksLikeClaim(text: string): boolean {
  return /^\s*\d{6}[\s-]?\d{2}\s*$/.test(text)
}
export function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex")
}

/** Who may drive the agent and who may approve (spec section 4). */
export class ConnectorGate implements Gate {
  private readonly clock: Clock
  private claim?: { hash: string; expiresAt: number; attempts: number }

  constructor(private readonly opts: GateOptions) {
    this.clock = opts.clock ?? realClock
  }

  private get config(): ConnectorConfig {
    return this.opts.config.current()
  }

  policyFor(chat: ChatKey, chatType: ChatType): ResponsePolicy {
    return this.config.chats[chat]?.policy ?? this.config.defaults[chatType]
  }

  exposureFor(chat: ChatKey): Exposure {
    return this.config.chats[chat]?.exposure ?? this.config.defaults.exposure
  }

  /** The working directory comes from config only, never from a chat message. */
  cwdFor(chat: ChatKey): string {
    return this.config.chats[chat]?.cwd ?? this.config.defaults.cwd
  }

  isAllowed(user: UserKey): boolean {
    const c = this.config
    return c.owner === user || c.allowFrom.includes(user)
  }

  isApprover(user: UserKey): boolean {
    const c = this.config
    return c.approvers.includes(user) || (c.approvers.length === 0 && c.owner === user)
  }

  /**
   * A tool approval needs an approver; other questions the session asks (a confirm, a choice,
   * an input) may be answered by approvers and allowlisted people. Either way the request must
   * still be pending and unexpired. That it belongs to the thread clicked in is checked by
   * Approvals, which knows the thread of the click.
   */
  canApprove(user: UserKey, approval: PendingApproval): boolean {
    if (approval.state !== "pending" || approval.expiresAt <= this.clock.now()) return false
    if (approval.kind === "approval") return this.isApprover(user)
    return this.isApprover(user) || this.isAllowed(user)
  }

  onMessage(e: InboundMessage, threadActive: boolean, threadMuted = false): GateDecision {
    const bots = this.opts.botIdentities?.() ?? []
    if (bots.some((b) => b.platform === e.from.platform && b.userId === e.from.userId))
      return { record: false, respond: false, reason: "self" }
    if (e.from.isBot) return { record: false, respond: false, reason: "bot" }

    const user = userKey(e.from)
    const allowed = this.isAllowed(user)
    const group = e.chatType === "group"
    const record = group || allowed

    // From before the hub started, or redelivered after a reconnect (a laptop that slept with the
    // hub running): either way the sender was not answered at the time.
    if (e.at < this.opts.startedAt - STALE_GRACE_MS || e.at < this.clock.now() - LATE_GRACE_MS)
      return { record, respond: false, reason: "stale" }

    const chat = chatOf(e.thread)
    const policy = this.policyFor(chat, e.chatType)
    if (threadMuted || this.config.chats[chat]?.muted) return { record, respond: false, reason: "muted" }
    if (policy.mode === "record") return { record, respond: false, reason: "record_only" }
    if (policy.who === "allowlist" && !allowed)
      return { record, respond: false, reason: "not_allowlisted", ...(group ? {} : { pairing: true }) }
    if (group && policy.trigger === "mention" && !threadActive && !e.mentionsBot)
      return { record, respond: false, reason: "needs_mention" }
    return { record, respond: true }
  }

  // ---------- owner claim ----------

  /** A new single-use owner claim code (replacing any earlier one); only its hash is kept. */
  createClaim(): { code: string; expiresAt: number; hash: string } {
    const code = makeClaimCode()
    const expiresAt = this.clock.now() + CLAIM_TTL_MS
    this.claim = { hash: hashCode(code), expiresAt, attempts: 0 }
    return { code, expiresAt, hash: this.claim.hash }
  }

  /** Restores a claim the hub saved in hub.json (hash only). */
  restoreClaim(hash: string, expiresAt: number): void {
    if (expiresAt > this.clock.now()) this.claim = { hash, expiresAt, attempts: 0 }
  }

  claimState(): { hash: string; expiresAt: number } | undefined {
    if (!this.claim || this.claim.expiresAt <= this.clock.now()) return undefined
    return { hash: this.claim.hash, expiresAt: this.claim.expiresAt }
  }

  /**
   * A DM that is exactly the current claim code makes its sender the owner (allowlisted, an
   * approver, and their DM the home channel). Returns "claimed", "rejected" for a wrong code
   * (counted; too many void the claim), or undefined when the message is not a claim attempt.
   */
  tryClaim(e: InboundMessage): "claimed" | "rejected" | undefined {
    if (e.chatType !== "dm" || !looksLikeClaim(e.text)) return undefined
    const claim = this.claim
    if (!claim || claim.expiresAt <= this.clock.now()) return "rejected"
    const code = normalizeClaimCode(e.text)
    if (!code || hashCode(code) !== claim.hash) {
      claim.attempts++
      if (claim.attempts >= MAX_CLAIM_ATTEMPTS) this.claim = undefined
      return "rejected"
    }
    this.claim = undefined
    const user = userKey(e.from)
    this.opts.config.update((draft) => {
      draft.owner = user
      if (!draft.allowFrom.includes(user)) draft.allowFrom.push(user)
      if (!draft.approvers.includes(user)) draft.approvers.push(user)
      draft.homeChannel = e.thread
      draft.pending = draft.pending.filter((p) => p.user !== user)
    })
    return "claimed"
  }

  // ---------- pairing requests ----------

  /** Unexpired pairing requests. */
  listPairs(): PairEntry[] {
    const cutoff = this.clock.now() - PAIR_TTL_MS
    return this.config.pending.filter((p) => p.at > cutoff)
  }

  /**
   * A pairing code for someone not on the allowlist who wrote a DM. The same person within 10
   * minutes gets their earlier code back (`fresh: false`, so the bot need not answer again);
   * at most 20 requests are kept, the oldest go first.
   */
  requestPairing(from: Identity): { code: string; fresh: boolean } {
    const user = userKey(from)
    const now = this.clock.now()
    const existing = this.listPairs().find((p) => p.user === user)
    if (existing && now - existing.at < PAIR_REPEAT_MS) return { code: existing.code, fresh: false }
    const taken = new Set(this.config.pending.map((p) => p.code))
    let code: string
    do code = String(randomInt(0, 1_000_000)).padStart(6, "0")
    while (taken.has(code))
    const entry: PairEntry = { code, user, at: now, ...(from.name ? { name: from.name } : {}) }
    this.opts.config.update((draft) => {
      const cutoff = now - PAIR_TTL_MS
      draft.pending = [...draft.pending.filter((p) => p.at > cutoff && p.user !== user), entry].slice(
        -MAX_PENDING_PAIRS,
      )
    })
    return { code, fresh: true }
  }

  /** Adds the requester to the allowlist (and approvers when asked); undefined for an unknown or expired code. */
  approvePairing(code: string, approver = false): PairEntry | undefined {
    const entry = this.listPairs().find((p) => p.code === code.trim())
    if (!entry) return undefined
    this.opts.config.update((draft) => {
      draft.pending = draft.pending.filter((p) => p.code !== entry.code)
      if (!draft.allowFrom.includes(entry.user)) draft.allowFrom.push(entry.user)
      if (approver && !draft.approvers.includes(entry.user)) draft.approvers.push(entry.user)
    })
    return entry
  }

  denyPairing(code: string): PairEntry | undefined {
    const entry = this.config.pending.find((p) => p.code === code.trim())
    if (!entry) return undefined
    this.opts.config.update((draft) => {
      draft.pending = draft.pending.filter((p) => p.code !== entry.code)
    })
    return entry
  }
}
