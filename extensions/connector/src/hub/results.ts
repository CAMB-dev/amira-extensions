/** Result shapes of hub operations whose payload protocol.ts leaves open (shared by daemon and clients). */
import type { ThreadRef, UserKey } from "../core/types.ts"
import type { ConnectorConfig } from "../store/schema.ts"

export type ThreadState = "working" | "idle" | "blocked" | "released"

export interface HubThreadInfo {
  thread: ThreadRef
  chat: string
  chatName?: string
  chatType?: "dm" | "group"
  title?: string
  state: ThreadState
  cwd: string
  sessionId?: string
  lastActiveAt: number
  muted?: boolean
}

export interface HubTailEntry {
  at: number
  kind: "user" | "assistant" | "tool" | "approval" | "notice" | "error"
  text: string
  /** For kind "tool": the tool name; args/output stay out of chat-facing places but may show here. */
  tool?: string
  state?: "running" | "done" | "error"
  from?: string
}

export interface PendingPair {
  code: string
  user: UserKey
  name?: string
  at: number
}

export interface ConnectionTestResult {
  ok: boolean
  bot?: { name?: string; openId?: string }
  message?: string
  /** Developer console link when the app needs publishing or admin approval. */
  consoleUrl?: string
}

export interface ClaimResult {
  code: string
  expiresAt: number
}

export interface ProbeResult {
  ready: boolean
  pid: number
  version: string
  state: string
}

export interface ConfigResult {
  config: ConnectorConfig
}
