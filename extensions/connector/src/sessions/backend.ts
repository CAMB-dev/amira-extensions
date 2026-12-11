import type { ThreadRef } from "../core/types.ts"

/**
 * One event of a thread's session. Amira rpc events keep their envelope fields; the backend adds
 * its own lifecycle events:
 * - `connector.exit` {code, error?}: the child ended unexpectedly (the session is gone);
 * - `connector.closed` {reason}: the backend closed it on purpose (idle, release, shutdown);
 * - `connector.recovered` {text?, reason?}: events were lost; this is the last turn as read back.
 */
export interface SessionEvent {
  type: string
  data: Record<string, unknown>
  seq?: number
  sessionId?: string
  turnId?: string
  parentSessionId?: string
}

export class SessionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "SessionError"
  }
}

export interface ChatSession {
  readonly thread: ThreadRef
  readonly sessionId?: string
  readonly busy: boolean
  /** Asked to resume a session that could not be resumed; this is a new one. */
  readonly resumeFailed?: boolean
  prompt(text: string, display?: string): Promise<{ turnId: string }>
  steer(text: string, display?: string): Promise<{ queued: boolean }>
  abort(): Promise<void>
  /** ui.respond; value null = cancel. Rejects with SessionError code "not_found" when it is gone. */
  respond(requestId: string, value: unknown): Promise<void>
  /** Subscribe to events; returns the unsubscribe function. */
  onEvent(fn: (e: SessionEvent) => void): () => void
}

export interface AcquireOptions {
  cwd: string
  resume?: string
  signal?: AbortSignal
  /** Called when the pool is full and this request waits; `ahead` = requests before it. */
  onQueued?: (ahead: number) => void
}

export interface SessionBackend {
  acquire(thread: ThreadRef, opts: AcquireOptions): Promise<ChatSession>
  release(thread: ThreadRef): Promise<void>
  active(): { thread: ThreadRef; pid?: number; busy: boolean; idleSince?: number; sessionId?: string }[]
  /** Requests waiting for a free slot. */
  queued(): number
  /** The configured maximum of live sessions. */
  readonly max: number
  close(): Promise<void>
}
