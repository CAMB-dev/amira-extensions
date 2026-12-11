// Hub IPC protocol (spec §11.4). FROZEN: changing a type here needs agreement with builders A/B.
// Transport: one connection, one JSON request line, one JSON response line (see transport.ts).
import type { AdapterHealth, ThreadRef, UserKey } from "../core/types.ts"
import type { ConfigPatch } from "../store/schema.ts"

/** Mirrors PendingApproval["state"] from core/approvals.ts (§6.2). */
export type ApprovalState = "pending" | "answering" | "answered" | "expired" | "cancelled"

/** Mirrors NotifyEvent from core/notifier.ts (§8); Phase 3. */
export interface NotifyEvent {
  kind: "turn.end" | "approval" | "blocked" | "error"
  sessionId: string
  title: string
  summary: string
  approval?: { id: string; tool?: string }
}

export type HubRequest =
  | { op: "probe" }
  | { op: "status" }
  | { op: "config.get" }
  | { op: "config.patch"; rev: number; patch: ConfigPatch }
  | { op: "threads.list" }
  | { op: "thread.stop"; thread: ThreadRef }
  | { op: "thread.release"; thread: ThreadRef }
  | { op: "thread.reset"; thread: ThreadRef }
  | { op: "thread.mute"; thread: ThreadRef; muted: boolean }
  | { op: "thread.tail"; thread: ThreadRef; limit?: number }
  // Added in 0.1.2: text from the local TUI's thread page, for that thread's session (not the chat).
  | { op: "thread.send"; thread: ThreadRef; text: string }
  | { op: "pair.list" }
  | { op: "pair.approve"; code: string; approver?: boolean }
  | { op: "pair.deny"; code: string }
  | { op: "claim.create" } // 生成 owner 认领码，返回明文一次
  | { op: "connection.test" }
  | { op: "watch"; sinceSeq: number; timeoutMs?: number } // 长轮询，≤ 25 s
  | { op: "notify"; event: NotifyEvent } // Phase 3；现在返回 not_supported
  | { op: "stop" }

export type HubOp = HubRequest["op"]

export interface HubEnvelope {
  token: string
  request: HubRequest
}

export type HubErrorCode =
  | "unauthorized"
  | "invalid"
  | "conflict"
  | "not_found"
  | "not_supported"
  | "internal"

export type HubResponse<T = unknown> =
  | { ok: true; result: T }
  | { ok: false; error: { code: HubErrorCode; message: string } }

export interface HubStatus {
  version: string
  pid: number
  startedAt: number
  state: "starting" | "running" | "auth_failed" | "stopping"
  lastError?: string
  platforms: {
    id: string
    health: AdapterHealth
    bot?: { name?: string; openId?: string }
    collect: "all" | "mentions" | "unknown"
  }[]
  sessions: { active: number; busy: number; queued: number; max: number }
  pendingApprovals: number
  pendingPairs: number
}

export type HubEvent =
  | { seq: number; at: number; type: "status"; status: HubStatus }
  | {
      seq: number
      at: number
      type: "thread"
      thread: ThreadRef
      state: "working" | "idle" | "blocked" | "released"
      title?: string
    }
  | { seq: number; at: number; type: "pair.request"; code: string; name?: string }
  | { seq: number; at: number; type: "claimed"; owner: UserKey; name?: string }
  | { seq: number; at: number; type: "approval"; thread: ThreadRef; id: string; state: ApprovalState }
  | { seq: number; at: number; type: "log"; level: "info" | "warn" | "error"; text: string }

/** Result of `watch`: events after sinceSeq, or reset when sinceSeq fell out of the ring. */
export type HubWatchResult = { events: HubEvent[]; cursor: number } | { reset: true; cursor: number }

/** Size and timing limits shared by server and client. */
export const HUB_MAX_REQUEST_BYTES = 1024 * 1024
export const HUB_MAX_RESPONSE_BYTES = 8 * 1024 * 1024
export const HUB_IDLE_TIMEOUT_MS = 2000
export const HUB_WATCH_MAX_MS = 25_000
export const HUB_EVENT_RING = 500
