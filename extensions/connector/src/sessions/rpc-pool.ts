import type { Clock } from "../core/clock.ts"
import { realClock } from "../core/clock.ts"
import { errorMessage, type Logger, nullLogger } from "../core/log.ts"
import type { ThreadRef } from "../core/types.ts"
import { HUB_PID_ENV } from "../hub/child-watchdog.ts"
import {
  type AcquireOptions,
  type ChatSession,
  type SessionBackend,
  SessionError,
  type SessionEvent,
} from "./backend.ts"
import { type JsonObject, object, type PipeFactory, RpcClient, type RpcExit } from "./rpc-client.ts"

type Value<T> = T | (() => T)
const read = <T>(v: Value<T>): T => (typeof v === "function" ? (v as () => T)() : v)

export interface RpcPoolOptions {
  /** The command line that starts Amira, e.g. PackageCommandContext.amiraArgv. */
  amiraArgv: string[]
  maxChildren: Value<number>
  idleMinutes: Value<number>
  /** Child `-m`; unset uses the user's settings. */
  model?: Value<string | undefined>
  /** Added to process.env for the children. */
  env?: Record<string, string | undefined>
  pipeFactory?: PipeFactory
  clock?: Clock
  log?: Logger
  /** How long a child may take to announce its session. Default 45 s. */
  startupTimeoutMs?: number
  /** How often idle children are looked for; 0 = never on a timer (call reap()). Default 30 s. */
  reapIntervalMs?: number
}

/**
 * The environment of a thread's child: the hub's, without the bot credentials (the agent's tools
 * must not be able to print the App Secret), plus the hub's PID so the child ends with the hub.
 */
export function childEnv(
  base: Record<string, string | undefined>,
  thread: ThreadRef,
  hubPid: number = process.pid,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(base)) if (!/^AMIRA_CONNECTOR_LARK_/i.test(key)) env[key] = value
  env.AMIRA_CONNECTOR_CHILD = "1"
  env.AMIRA_CONNECTOR_THREAD = thread
  env[HUB_PID_ENV] = String(hubPid)
  return env
}

/** The argv of a thread's child. Never passes --permission-mode: chat sessions use the user's settings. */
export function childArgv(amiraArgv: string[], cwd: string, resume?: string, model?: string): string[] {
  return [
    ...amiraArgv,
    "--rpc",
    "-C",
    cwd,
    ...(resume ? ["--resume", resume] : []),
    ...(model ? ["-m", model] : []),
  ]
}

/** One `amira --rpc` child serving one chat thread. */
export class RpcChatSession implements ChatSession {
  sessionId?: string
  busy = false
  resumeFailed = false
  lastActivity: number
  readonly pendingUi = new Set<string>()
  private readonly listeners = new Set<(e: SessionEvent) => void>()
  private closingReason?: string
  private ready?: () => void
  private recovering = false
  ended = false
  /** Called when the session stops working (turn ended, questions answered): a slot may free up. */
  onIdle?: () => void

  constructor(
    readonly thread: ThreadRef,
    readonly client: RpcClient,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly onEnd: (session: RpcChatSession) => void,
  ) {
    this.lastActivity = clock.now()
    client.onEvent = (event) => this.onRpcEvent(event)
    client.onExit = (exit) => this.onRpcExit(exit)
  }

  get pid(): number | undefined {
    return this.client.pid
  }

  get working(): boolean {
    return this.busy || this.pendingUi.size > 0
  }

  /** Starts the child and waits for its root session.start, then syncs state. */
  async start(argv: string[], cwd: string, env: Record<string, string | undefined>, timeoutMs: number) {
    const announced = new Promise<void>((resolve) => {
      this.ready = resolve
    })
    this.client.start(argv, { cwd, env })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        announced,
        this.client.exited.then((exit) => {
          throw new SessionError(
            "child_exit",
            `Amira exited before it was ready (${exit.code ?? exit.error ?? "unknown"})`,
          )
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new SessionError("timeout", "Amira did not start in time")),
            timeoutMs,
          )
        }),
      ])
      const state = await this.client.call("state", {}, 10_000)
      if (typeof state.sessionId === "string") this.sessionId = state.sessionId
      this.busy = state.busy === true
      for (const request of Array.isArray(state.uiRequests) ? state.uiRequests : [])
        if (typeof object(request).requestId === "string")
          this.pendingUi.add(String(object(request).requestId))
      if (!this.sessionId) throw new SessionError("protocol", "Amira did not report a session id")
    } catch (error) {
      this.closingReason = "startup failed"
      this.client.close(0)
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private emit(e: SessionEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(e)
      } catch (error) {
        this.log.error("session listener failed", { error: errorMessage(error) })
      }
    }
  }

  private onRpcEvent(event: JsonObject): void {
    const type = String(event.type)
    const data = object(event.data)
    this.lastActivity = this.clock.now()
    const wasWorking = this.working
    if (type === "session.start" && !event.parentSessionId && !this.sessionId) {
      if (typeof event.sessionId === "string") this.sessionId = event.sessionId
      this.ready?.()
    }
    const root = event.sessionId === this.sessionId
    if (root && type === "turn.start") this.busy = true
    if (root && type === "turn.end") this.busy = false
    if (root && type === "status.changed") {
      if (data.status === "working" || data.status === "blocked") this.busy = true
      if (data.status === "idle" || data.status === "error") this.busy = false
    }
    if (type === "ui.request" && typeof data.requestId === "string") this.pendingUi.add(data.requestId)
    if (type === "ui.resolved" && typeof data.requestId === "string") this.pendingUi.delete(data.requestId)
    this.emit({
      type,
      data,
      ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
      ...(typeof event.sessionId === "string" ? { sessionId: event.sessionId } : {}),
      ...(typeof event.turnId === "string" ? { turnId: event.turnId } : {}),
      ...(typeof event.parentSessionId === "string" ? { parentSessionId: event.parentSessionId } : {}),
    })
    if (type === "events.lost") void this.recover()
    if (wasWorking && !this.working) this.onIdle?.()
  }

  /** Lost events: re-read state and the last turn, and hand the result on as connector.recovered. */
  private async recover(): Promise<void> {
    if (this.recovering) return
    this.recovering = true
    try {
      const state = await this.client.call("state")
      this.busy = state.busy === true
      this.pendingUi.clear()
      for (const request of Array.isArray(state.uiRequests) ? state.uiRequests : [])
        if (typeof object(request).requestId === "string")
          this.pendingUi.add(String(object(request).requestId))
      const last = await this.client.call("session.read", { what: "lastTurn" })
      this.emit({
        type: "connector.recovered",
        data: {
          ...(typeof last.text === "string" ? { text: last.text } : {}),
          ...(typeof last.reason === "string" ? { reason: last.reason } : {}),
          ...(typeof last.turnId === "string" ? { turnId: last.turnId } : {}),
          busy: this.busy,
        },
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      })
    } catch (error) {
      this.log.warn("could not recover lost events", { error: errorMessage(error) })
    } finally {
      this.recovering = false
    }
  }

  private onRpcExit(exit: RpcExit): void {
    this.ended = true
    this.busy = false
    this.pendingUi.clear()
    if (this.closingReason) {
      this.emit({ type: "connector.closed", data: { reason: this.closingReason } })
    } else {
      // stderr stays in the hub log; it can hold paths and secrets.
      this.log.warn("session child exited", {
        thread: this.thread,
        code: exit.code,
        error: exit.error,
        stderr: this.client.stderrTail.slice(-2000),
      })
      this.emit({
        type: "connector.exit",
        data: { code: exit.code, ...(exit.error ? { error: exit.error } : {}) },
      })
    }
    this.listeners.clear()
    this.onEnd(this)
  }

  onEvent(fn: (e: SessionEvent) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  async prompt(text: string, display?: string): Promise<{ turnId: string }> {
    this.lastActivity = this.clock.now()
    const result = await this.client.call("prompt", {
      text,
      ...(display ? { display: { text: display } } : {}),
    })
    this.busy = true
    return { turnId: String(result.turnId ?? "") }
  }

  async steer(text: string, display?: string): Promise<{ queued: boolean }> {
    this.lastActivity = this.clock.now()
    const result = await this.client.call("steer", {
      text,
      ...(display ? { display: { text: display } } : {}),
    })
    return { queued: result.queued === true }
  }

  async abort(): Promise<void> {
    this.lastActivity = this.clock.now()
    await this.client.call("abort", {}, 3000)
  }

  async respond(requestId: string, value: unknown): Promise<void> {
    this.lastActivity = this.clock.now()
    await this.client.call("ui.respond", { requestId, value })
  }

  /** Ends the child on purpose; resolves once it exited (bounded). */
  async close(reason: string, graceMs = 2000): Promise<void> {
    if (this.ended) return
    this.closingReason ??= reason
    this.client.close(graceMs)
    let timer: ReturnType<typeof setTimeout> | undefined
    const exited = await Promise.race([
      this.client.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs + 5000)
      }),
    ])
    if (timer) clearTimeout(timer)
    if (!exited) this.client.close(0)
  }
}

interface Waiter {
  thread: ThreadRef
  opts: AcquireOptions
  resolve: (s: ChatSession) => void
  reject: (e: Error) => void
}

/**
 * A pool of `amira --rpc` children, one per chat thread (spec 5.3). Full: the child idle the
 * longest makes room; when all are working, requests wait in FIFO order. Idle children are
 * closed after `idleMinutes`; the thread mapping (kept by the Router) resumes them later.
 */
export class RpcPool implements SessionBackend {
  private readonly sessions = new Map<ThreadRef, RpcChatSession>()
  private readonly starting = new Map<ThreadRef, Promise<RpcChatSession>>()
  private readonly waiting: Waiter[] = []
  private readonly clock: Clock
  private readonly log: Logger
  private reapTimer: unknown
  private closed = false

  constructor(private readonly opts: RpcPoolOptions) {
    this.clock = opts.clock ?? realClock
    this.log = opts.log ?? nullLogger
    this.scheduleReap()
  }

  get max(): number {
    return Math.max(1, read(this.opts.maxChildren))
  }

  private scheduleReap(): void {
    const every = this.opts.reapIntervalMs ?? 30_000
    if (!every || this.closed) return
    this.reapTimer = this.clock.setTimeout(() => {
      this.reapTimer = undefined
      void this.reap().finally(() => this.scheduleReap())
    }, every)
  }

  private used(): number {
    return this.sessions.size + this.starting.size
  }

  /** The live child idle the longest that may be closed to make room. */
  private evictable(): RpcChatSession | undefined {
    let best: RpcChatSession | undefined
    for (const s of this.sessions.values())
      if (!s.working && !s.ended && (!best || s.lastActivity < best.lastActivity)) best = s
    return best
  }

  async acquire(thread: ThreadRef, opts: AcquireOptions): Promise<ChatSession> {
    if (this.closed) throw new SessionError("closed", "The session pool is closed")
    const live = this.sessions.get(thread)
    if (live && !live.ended) {
      live.lastActivity = this.clock.now()
      return live
    }
    const pending = this.starting.get(thread)
    if (pending) return pending
    if (this.used() < this.max) return this.spawn(thread, opts)
    const victim = this.evictable()
    if (victim) {
      this.log.info("closing the longest idle session to make room", { thread: victim.thread })
      // Remove it now so the slot is ours, even before the child confirms its exit.
      this.sessions.delete(victim.thread)
      void victim.close("evicted")
      return this.spawn(thread, opts)
    }
    return new Promise<ChatSession>((resolve, reject) => {
      const waiter: Waiter = { thread, opts, resolve, reject }
      this.waiting.push(waiter)
      opts.signal?.addEventListener(
        "abort",
        () => {
          const i = this.waiting.indexOf(waiter)
          if (i >= 0) {
            this.waiting.splice(i, 1)
            reject(new SessionError("aborted", "Stopped while waiting for a free session"))
          }
        },
        { once: true },
      )
      opts.onQueued?.(this.waiting.length - 1)
    })
  }

  private spawn(thread: ThreadRef, opts: AcquireOptions): Promise<RpcChatSession> {
    const promise = (async () => {
      try {
        return await this.startChild(thread, opts.cwd, opts.resume)
      } catch (error) {
        if (!opts.resume || this.closed) throw error
        this.log.warn("could not resume the session; starting a new one", {
          thread,
          resume: opts.resume,
          error: errorMessage(error),
        })
        const fresh = await this.startChild(thread, opts.cwd)
        fresh.resumeFailed = true
        return fresh
      }
    })()
    this.starting.set(thread, promise)
    return promise.then(
      (session) => {
        this.starting.delete(thread)
        if (this.closed) {
          void session.close("shutdown")
          throw new SessionError("closed", "The session pool is closed")
        }
        this.sessions.set(thread, session)
        return session
      },
      (error) => {
        this.starting.delete(thread)
        this.drain()
        throw error
      },
    )
  }

  private async startChild(thread: ThreadRef, cwd: string, resume?: string): Promise<RpcChatSession> {
    const client = new RpcClient(this.opts.pipeFactory)
    const session = new RpcChatSession(thread, client, this.clock, this.log, (s) => this.onEnd(s))
    session.onIdle = () => {
      if (this.waiting.length) this.drain()
    }
    const argv = childArgv(this.opts.amiraArgv, cwd, resume, read(this.opts.model ?? undefined))
    const env = childEnv({ ...process.env, ...this.opts.env }, thread)
    await session.start(argv, cwd, env, this.opts.startupTimeoutMs ?? 45_000)
    return session
  }

  private onEnd(session: RpcChatSession): void {
    if (this.sessions.get(session.thread) === session) this.sessions.delete(session.thread)
    this.drain()
  }

  private drain(): void {
    while (this.waiting.length && !this.closed) {
      if (this.used() >= this.max) {
        const victim = this.evictable()
        if (!victim) return
        this.sessions.delete(victim.thread)
        void victim.close("evicted")
      }
      const next = this.waiting.shift()!
      const existing = this.sessions.get(next.thread) ?? this.starting.get(next.thread)
      if (existing) {
        Promise.resolve(existing).then(next.resolve, next.reject)
        continue
      }
      this.spawn(next.thread, next.opts).then(next.resolve, next.reject)
      this.waiting.forEach((w, i) => {
        w.opts.onQueued?.(i)
      })
    }
  }

  async release(thread: ThreadRef): Promise<void> {
    const session = this.sessions.get(thread)
    if (!session) return
    this.sessions.delete(thread)
    await session.close("released")
    this.drain()
  }

  /** Closes children with no turn and no open question for idleMinutes. */
  async reap(): Promise<void> {
    const limit = read(this.opts.idleMinutes) * 60_000
    const now = this.clock.now()
    const idle = [...this.sessions.values()].filter((s) => !s.working && now - s.lastActivity >= limit)
    await Promise.all(
      idle.map((s) => {
        this.sessions.delete(s.thread)
        this.log.info("closing idle session", { thread: s.thread })
        return s.close("idle")
      }),
    )
    if (idle.length) this.drain()
  }

  active() {
    return [...this.sessions.values()].map((s) => ({
      thread: s.thread,
      ...(s.pid !== undefined ? { pid: s.pid } : {}),
      busy: s.working,
      ...(s.working ? {} : { idleSince: s.lastActivity }),
      ...(s.sessionId ? { sessionId: s.sessionId } : {}),
    }))
  }

  queued(): number {
    return this.waiting.length
  }

  get(thread: ThreadRef): RpcChatSession | undefined {
    return this.sessions.get(thread)
  }

  /** Hub stop: abort busy children, then close them all (bounded). */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.reapTimer !== undefined) this.clock.clearTimeout(this.reapTimer)
    for (const w of this.waiting.splice(0)) w.reject(new SessionError("closed", "The connector is stopping"))
    await Promise.allSettled([...this.starting.values()])
    const all = [...this.sessions.values()]
    await Promise.allSettled(all.filter((s) => s.busy).map((s) => s.abort()))
    await Promise.allSettled(all.map((s) => s.close("shutdown")))
    this.sessions.clear()
  }
}
