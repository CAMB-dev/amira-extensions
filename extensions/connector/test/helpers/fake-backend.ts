import type { ThreadRef } from "../../src/core/types.ts"
import type { AcquireOptions, ChatSession, SessionBackend, SessionEvent } from "../../src/sessions/backend.ts"
import { SessionError } from "../../src/sessions/backend.ts"

export interface SessionCall {
  op: "prompt" | "steer" | "abort" | "respond"
  text?: string
  display?: string
  requestId?: string
  value?: unknown
}

/** A scriptable in-memory session: tests emit the events a real child would. */
export class FakeSession implements ChatSession {
  busy = false
  resumeFailed = false
  readonly calls: SessionCall[] = []
  private readonly listeners = new Set<(e: SessionEvent) => void>()
  private turn = 0
  /** respond() rejects with not_found for these request ids. */
  readonly goneRequests = new Set<string>()
  /** What prompt() does besides recording: by default starts a turn. */
  autoTurn = true
  ended = false

  constructor(
    readonly thread: ThreadRef,
    public sessionId: string,
    readonly opts: AcquireOptions,
  ) {}

  onEvent(fn: (e: SessionEvent) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit(type: string, data: Record<string, unknown> = {}, extra: Partial<SessionEvent> = {}): void {
    if (type === "turn.start") this.busy = true
    if (type === "turn.end") this.busy = false
    const e: SessionEvent = { type, data, sessionId: this.sessionId, ...extra }
    for (const fn of [...this.listeners]) fn(e)
  }

  async prompt(text: string, display?: string): Promise<{ turnId: string }> {
    if (this.busy) throw new SessionError("busy", "a turn is running")
    this.calls.push({ op: "prompt", text, ...(display ? { display } : {}) })
    const turnId = `t_${++this.turn}`
    if (this.autoTurn) queueMicrotask(() => this.emit("turn.start", {}, { turnId }))
    return { turnId }
  }

  async steer(text: string, display?: string): Promise<{ queued: boolean }> {
    this.calls.push({ op: "steer", text, ...(display ? { display } : {}) })
    return { queued: this.busy }
  }

  async abort(): Promise<void> {
    this.calls.push({ op: "abort" })
    if (this.busy) queueMicrotask(() => this.emit("turn.end", { reason: "aborted", steps: 0 }))
  }

  async respond(requestId: string, value: unknown): Promise<void> {
    this.calls.push({ op: "respond", requestId, value })
    if (this.goneRequests.has(requestId)) throw new SessionError("not_found", "no pending request")
    queueMicrotask(() =>
      this.emit("ui.resolved", { requestId, cancelled: value === null }, { sessionId: "host" }),
    )
  }

  // Script helpers
  delta(text: string): void {
    this.emit("message.delta", { kind: "text", text })
  }
  end(reason: "done" | "error" | "aborted" = "done", error?: string): void {
    this.emit("turn.end", { reason, steps: 1, ...(error ? { error } : {}) })
  }
  approval(requestId: string, tool = "bash", message = "Runs a command.\nls -la", preview?: string[]): void {
    this.emit(
      "ui.request",
      {
        requestId,
        kind: "confirm",
        title: `Allow ${tool}?`,
        message,
        always: true,
        other: true,
        source: "approval",
        ...(preview ? { preview: preview.map((text) => ({ kind: "code", text })) } : {}),
      },
      { sessionId: "host" },
    )
  }
  exit(code = 1): void {
    this.ended = true
    this.emit("connector.exit", { code })
    this.listeners.clear()
  }
}

/** A SessionBackend over FakeSessions, with an optional capacity to test queueing. */
export class FakeBackend implements SessionBackend {
  readonly sessions = new Map<ThreadRef, FakeSession>()
  readonly acquired: { thread: ThreadRef; opts: AcquireOptions }[] = []
  readonly released: ThreadRef[] = []
  /** resume ids that "cannot be found". */
  readonly missing = new Set<string>()
  closed = false
  private n = 0
  private readonly waiting: { thread: ThreadRef; opts: AcquireOptions; resolve: (s: ChatSession) => void }[] =
    []

  constructor(readonly max = 4) {}

  async acquire(thread: ThreadRef, opts: AcquireOptions): Promise<ChatSession> {
    this.acquired.push({ thread, opts })
    const live = this.sessions.get(thread)
    if (live && !live.ended) return live
    if (this.sessions.size >= this.max) {
      return new Promise((resolve) => {
        this.waiting.push({ thread, opts, resolve })
        opts.onQueued?.(this.waiting.length - 1)
      })
    }
    return this.create(thread, opts)
  }

  private create(thread: ThreadRef, opts: AcquireOptions): FakeSession {
    const resumeOk = opts.resume && !this.missing.has(opts.resume)
    const s = new FakeSession(thread, resumeOk ? opts.resume! : `s_${++this.n}`, opts)
    if (opts.resume && !resumeOk) s.resumeFailed = true
    this.sessions.set(thread, s)
    return s
  }

  /** Ends a session as the pool would (idle or released) and lets a waiter in. */
  closeSession(thread: ThreadRef, reason = "idle"): void {
    const s = this.sessions.get(thread)
    if (!s) return
    this.sessions.delete(thread)
    s.ended = true
    s.emit("connector.closed", { reason })
    const next = this.waiting.shift()
    if (next) next.resolve(this.create(next.thread, next.opts))
  }

  async release(thread: ThreadRef): Promise<void> {
    this.released.push(thread)
    this.closeSession(thread, "released")
  }

  active() {
    return [...this.sessions.values()].map((s) => ({
      thread: s.thread,
      busy: s.busy,
      sessionId: s.sessionId,
    }))
  }

  queued(): number {
    return this.waiting.length
  }

  async close(): Promise<void> {
    this.closed = true
    for (const s of this.sessions.values()) if (s.busy) await s.abort()
    for (const t of [...this.sessions.keys()]) this.closeSession(t, "shutdown")
  }
}
