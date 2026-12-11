import type { ChatSession, SessionBackend, SessionEvent } from "../sessions/backend.ts"
import { SessionError } from "../sessions/backend.ts"
import type { ChatLog } from "../store/chat-log.ts"
import type { ThreadRecord, ThreadStore } from "../store/threads.ts"
import type { Approvals } from "./approvals.ts"
import type { Clock } from "./clock.ts"
import { realClock } from "./clock.ts"
import { buildPrompt, selectContext } from "./collector.ts"
import { oneLine, truncate } from "./content.ts"
import type { ConnectorGate, GateDecision } from "./gate.ts"
import { errorMessage, type Logger, nullLogger } from "./log.ts"
import { redact } from "./redact.ts"
import { resultText, Streamer, taskTitle } from "./streamer.ts"
import { chatOf, decodeThread } from "./thread-ref.ts"
import type { Card, InboundMessage, PlatformAdapter, PostOptions, ThreadRef } from "./types.ts"

export type ThreadState = "working" | "idle" | "blocked" | "released"

export interface ThreadInfo extends ThreadRecord {
  state: ThreadState
  pid?: number
}

/** One rendered line of a thread's recent activity (hub thread.tail). */
export interface TailEntry {
  at: number
  kind: "user" | "assistant" | "tool" | "approval" | "notice" | "error"
  text: string
}

export const TAIL_LIMIT = 200
/** A new thread with no earlier turn in its chat takes context from this far back at most. */
export const FIRST_CONTEXT_WINDOW_MS = 24 * 60 * 60_000

export interface RouterOptions {
  adapter: PlatformAdapter
  backend: SessionBackend
  threads: ThreadStore
  chatLog: ChatLog
  gate: ConnectorGate
  approvals: Approvals
  clock?: Clock
  log?: Logger
  secrets?: () => readonly (string | undefined)[]
  onThreadState?: (thread: ThreadRef, state: ThreadState, title?: string) => void
}

interface Controller {
  session: ChatSession
  unsubscribe: () => void
  streamer?: Streamer
  /** Where replies go: the latest triggering message. */
  post: PostOptions
  lastMsg?: string
  state: ThreadState
}

export interface Router {
  handle(e: InboundMessage, decision: GateDecision): Promise<void>
  stop(thread: ThreadRef): Promise<void>
  reset(thread: ThreadRef): Promise<void>
  release(thread: ThreadRef): Promise<void>
  list(): ThreadInfo[]
}

/**
 * The prompt for text from the local terminal: marked as the owner's, so the model does not
 * take it for a chat message, and told that the chat did not see it.
 */
export function localPrompt(text: string): { text: string; display: string } {
  return {
    text: [
      '<local-message from="owner" via="local terminal">',
      "The connector's owner typed this on the local machine. It was not posted in the chat; your reply goes to the chat as usual.",
      text,
      "</local-message>",
    ].join("\n"),
    display: oneLine(redact(text), 200) || "(empty message)",
  }
}

/** Threads ↔ sessions (spec 5): opens, resumes, prompts or steers, and streams the replies. */
export class ConnectorRouter implements Router {
  private readonly controllers = new Map<ThreadRef, Controller>()
  private readonly chains = new Map<ThreadRef, Promise<void>>()
  private readonly tails = new Map<ThreadRef, TailEntry[]>()
  private readonly clock: Clock
  private readonly log: Logger
  private closed = false

  constructor(private readonly opts: RouterOptions) {
    this.clock = opts.clock ?? realClock
    this.log = opts.log ?? nullLogger
  }

  private secrets() {
    return this.opts.secrets?.() ?? []
  }

  /** Messages of one thread are handled in arrival order. */
  handle(e: InboundMessage, decision: GateDecision): Promise<void> {
    if (!decision.respond || this.closed) return Promise.resolve()
    const previous = this.chains.get(e.thread) ?? Promise.resolve()
    const next = previous
      .then(() => this.process(e))
      .catch((error) => this.fail(e, error))
      .finally(() => {
        if (this.chains.get(e.thread) === next) this.chains.delete(e.thread)
      })
    this.chains.set(e.thread, next)
    return next
  }

  /** Waits until every queued message was handed to its session. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.chains.values()])
  }

  private async fail(e: InboundMessage, error: unknown): Promise<void> {
    if (this.closed) return
    this.log.error("could not hand a message to its session", {
      thread: e.thread,
      error: errorMessage(error),
    })
    this.addTail(e.thread, "error", `Could not start the session: ${errorMessage(error)}`)
    await this.postCard(
      e.thread,
      {
        title: "Amira could not start",
        tone: "danger",
        body: [
          {
            type: "markdown",
            text: "The session for this thread could not be started. Check the hub log on the local machine.",
          },
        ],
        fallbackText:
          "Amira could not start a session for this thread. Check the hub log on the local machine.",
      },
      this.replyOpts(e),
    )
  }

  private replyOpts(e: InboundMessage): PostOptions {
    return e.chatType === "group" ? { replyTo: e.msg.id, inThread: true } : {}
  }

  private setState(thread: ThreadRef, ctl: Controller | undefined, state: ThreadState): void {
    if (ctl) {
      if (ctl.state === state) return
      ctl.state = state
    }
    try {
      this.opts.onThreadState?.(thread, state, this.opts.threads.get(thread)?.title)
    } catch {}
  }

  private addTail(thread: ThreadRef, kind: TailEntry["kind"], text: string): void {
    const list = this.tails.get(thread) ?? []
    list.push({ at: this.clock.now(), kind, text: truncate(redact(text, this.secrets()), 4000) })
    if (list.length > TAIL_LIMIT) list.splice(0, list.length - TAIL_LIMIT)
    this.tails.set(thread, list)
  }

  tail(thread: ThreadRef, limit = TAIL_LIMIT): TailEntry[] {
    return (this.tails.get(thread) ?? []).slice(-limit)
  }

  private record(e: InboundMessage): ThreadRecord {
    const existing = this.opts.threads.get(e.thread)
    if (existing) return existing
    const now = this.clock.now()
    const chat = chatOf(e.thread)
    return this.opts.threads.set({
      thread: e.thread,
      chat,
      ...(e.chatName ? { chatName: e.chatName } : {}),
      title: oneLine(redact(e.text), 60),
      cwd: this.opts.gate.cwdFor(chat),
      createdAt: now,
      lastActiveAt: now,
    })
  }

  /** Where collected context starts: this thread's last turn, else the chat's, else a day back. */
  private contextSince(record: ThreadRecord): number {
    if (record.lastCollectedAt !== undefined) return record.lastCollectedAt
    let latest: number | undefined
    for (const r of this.opts.threads.list())
      if (r.chat === record.chat && r.lastCollectedAt !== undefined)
        latest = Math.max(latest ?? 0, r.lastCollectedAt)
    return latest ?? this.clock.now() - FIRST_CONTEXT_WINDOW_MS
  }

  /** `local`: for text from this terminal, so waiting and a lost session are told in the tail only. */
  private async acquire(
    thread: ThreadRef,
    record: ThreadRecord,
    post: PostOptions,
    local = false,
  ): Promise<Controller> {
    const live = this.controllers.get(thread)
    if (live) return live
    // The working directory comes from config alone. If it changed, the old session (bound to
    // the old directory) is not resumed.
    const cwd = this.opts.gate.cwdFor(record.chat)
    let resume = record.sessionId
    if (cwd !== record.cwd) {
      resume = undefined
      this.opts.threads.update(thread, { cwd, sessionId: undefined })
    }
    let told = false
    const session = await this.opts.backend.acquire(thread, {
      cwd,
      ...(resume ? { resume } : {}),
      onQueued: (ahead) => {
        if (told) return
        told = true
        const text = `Queued: ${ahead + 1} ${ahead ? "requests are" : "request is"} ahead of this one.`
        if (local) return this.addTail(thread, "notice", text)
        void this.opts.adapter.post(thread, text, post).catch(() => {})
      },
    })
    const ctl: Controller = { session, unsubscribe: () => {}, post, state: "idle" }
    ctl.unsubscribe = session.onEvent((ev) => this.onSessionEvent(thread, ctl, ev))
    this.controllers.set(thread, ctl)
    if (session.sessionId) this.opts.threads.update(thread, { sessionId: session.sessionId })
    if (session.resumeFailed) {
      this.addTail(thread, "notice", "The earlier session could not be found; started a new one.")
      if (!local)
        await this.opts.adapter
          .post(thread, "The earlier session could not be found, so this is a new one.", post)
          .catch(() => {})
    }
    return ctl
  }

  private async process(e: InboundMessage): Promise<void> {
    const record = this.record(e)
    const isNew = !record.lastTurnAt
    const ctl = await this.acquire(e.thread, record, this.replyOpts(e))
    const entries = this.opts.chatLog.read(record.chat, this.contextSince(record))
    const context = selectContext(entries, { thread: e.thread, excludeMsgId: e.msg.id })
    const prompt = buildPrompt({
      platform: decodeThread(e.thread).platform,
      ...(e.chatName || record.chatName ? { chatName: e.chatName ?? record.chatName } : {}),
      message: e,
      context,
      isNew,
    })
    ctl.post = this.replyOpts(e)
    ctl.lastMsg = e.msg.id
    if (this.opts.adapter.react) void this.opts.adapter.react(e.msg, "ack", true).catch(() => {})
    this.addTail(e.thread, "user", `${e.from.name ?? e.from.userId}: ${e.text}`)
    if (ctl.session.busy) await ctl.session.steer(prompt.text, prompt.display)
    else {
      try {
        await ctl.session.prompt(prompt.text, prompt.display)
      } catch (error) {
        if (!(error instanceof SessionError && error.code === "busy")) throw error
        await ctl.session.steer(prompt.text, prompt.display)
      }
    }
    const now = this.clock.now()
    this.opts.threads.update(e.thread, {
      lastActiveAt: now,
      lastTurnAt: now,
      lastCollectedAt: Math.max(e.at, ...context.map((c) => c.at)),
      ...(ctl.session.sessionId ? { sessionId: ctl.session.sessionId } : {}),
      ...(e.chatName ? { chatName: e.chatName } : {}),
    })
  }

  /**
   * Text the owner typed in the local TUI's thread page (hub `thread.send`). It goes to the
   * thread's session as a prompt, or steers a running turn; it is not posted in the chat, and the
   * reply streams to the chat like any other. Queued behind the thread's chat messages. Unlike a
   * chat message, a failure is not posted in the chat: it rejects and goes into the thread's tail.
   */
  send(thread: ThreadRef, text: string): Promise<void> {
    if (this.closed) return Promise.reject(new Error("The connector is shutting down"))
    const record = this.opts.threads.get(thread)
    if (!record) return Promise.reject(new Error("No such thread"))
    const previous = this.chains.get(thread) ?? Promise.resolve()
    const run = previous
      .then(() => this.processLocal(thread, record, text))
      .catch((error) => {
        // The caller may have stopped waiting (the hub answers a queued send early): keep the
        // failure where the thread page shows it.
        this.log.error("could not hand a local message to its session", {
          thread,
          error: errorMessage(error),
        })
        this.addTail(thread, "error", `Could not send your message: ${errorMessage(error)}`)
        throw error
      })
    const next = run.then(
      () => {},
      () => {},
    )
    this.chains.set(thread, next)
    void next.finally(() => {
      if (this.chains.get(thread) === next) this.chains.delete(thread)
    })
    return run
  }

  private async processLocal(thread: ThreadRef, record: ThreadRecord, text: string): Promise<void> {
    const ctl = await this.acquire(
      thread,
      this.opts.threads.get(thread) ?? record,
      this.controllers.get(thread)?.post ?? {},
      true,
    )
    const prompt = localPrompt(text)
    this.addTail(thread, "user", `Local terminal: ${text}`)
    if (ctl.session.busy) await ctl.session.steer(prompt.text, prompt.display)
    else {
      // A turn this text starts answers no chat message: none gets its done or error reaction.
      const chatMsg = ctl.lastMsg
      ctl.lastMsg = undefined
      try {
        await ctl.session.prompt(prompt.text, prompt.display)
      } catch (error) {
        ctl.lastMsg = chatMsg
        if (!(error instanceof SessionError && error.code === "busy")) throw error
        await ctl.session.steer(prompt.text, prompt.display)
      }
    }
    const now = this.clock.now()
    this.opts.threads.update(thread, {
      lastActiveAt: now,
      lastTurnAt: now,
      ...(ctl.session.sessionId ? { sessionId: ctl.session.sessionId } : {}),
    })
  }

  private isRoot(ctl: Controller, ev: SessionEvent): boolean {
    return !ev.sessionId || ev.sessionId === ctl.session.sessionId
  }

  private onSessionEvent(thread: ThreadRef, ctl: Controller, ev: SessionEvent): void {
    if (this.controllers.get(thread) !== ctl) return
    const d = ev.data
    switch (ev.type) {
      case "turn.start":
        if (!this.isRoot(ctl, ev)) return
        if (ctl.streamer && !ctl.streamer.done) void ctl.streamer.finish("done")
        ctl.streamer = new Streamer({
          adapter: this.opts.adapter,
          thread,
          post: ctl.post,
          exposure: this.opts.gate.exposureFor(chatOf(thread)),
          clock: this.clock,
          log: this.log,
          secrets: () => this.secrets(),
        })
        void ctl.streamer.start()
        this.setState(thread, ctl, "working")
        return
      case "message.delta":
      case "tool.execute.start":
      case "tool.execute.end":
      case "subagent.start":
      case "subagent.end":
        if (!this.isRoot(ctl, ev)) return
        ctl.streamer?.onEvent(ev)
        if (ev.type === "tool.execute.start")
          this.addTail(
            thread,
            "tool",
            `▸ ${taskTitle(String(d.name ?? "tool"), d.args as Record<string, unknown>)}`,
          )
        if (ev.type === "tool.execute.end") {
          const failed = (d.result as { isError?: boolean } | undefined)?.isError || d.rejected
          this.addTail(
            thread,
            "tool",
            `${failed ? "✗" : "✓"} ${String(d.name ?? "tool")} ${oneLine(resultText(d.result), 160)}`,
          )
        }
        return
      case "ui.request":
        ctl.streamer?.onEvent(ev)
        this.addTail(thread, "approval", `? ${String(d.title ?? "Question")}`)
        this.setState(thread, ctl, "blocked")
        void this.opts.approvals
          .onRequest(thread, ctl.session, d, {
            post: ctl.post,
            cwd: this.opts.threads.get(thread)?.cwd ?? "",
          })
          .catch((error) => this.log.error("could not ask in the chat", { error: errorMessage(error) }))
        return
      case "ui.resolved":
        ctl.streamer?.onEvent(ev)
        void this.opts.approvals.onResolved(String(d.requestId))
        if (this.opts.approvals.pendingCount(thread) === 0)
          this.setState(thread, ctl, ctl.session.busy ? "working" : "idle")
        return
      case "turn.end": {
        if (!this.isRoot(ctl, ev)) return
        const reason = d.reason === "aborted" ? "aborted" : d.reason === "error" ? "error" : "done"
        const streamer = ctl.streamer
        ctl.streamer = undefined
        if (streamer) {
          const text = streamer.view.text
          void streamer.finish(reason, typeof d.error === "string" ? d.error : undefined).then(() => {
            if (text) this.addTail(thread, "assistant", text)
          })
        }
        if (reason !== "done")
          this.addTail(
            thread,
            "notice",
            reason === "aborted" ? "Turn stopped." : `Turn failed: ${String(d.error ?? "")}`,
          )
        if (ctl.lastMsg && this.opts.adapter.react) {
          const msg = { thread, id: ctl.lastMsg }
          void this.opts.adapter
            .react(msg, "ack", false)
            .then(() => this.opts.adapter.react?.(msg, reason === "done" ? "done" : "error", true))
            .catch(() => {})
        }
        this.opts.threads.update(thread, { lastActiveAt: this.clock.now() })
        this.setState(thread, ctl, this.opts.approvals.pendingCount(thread) ? "blocked" : "idle")
        return
      }
      case "connector.recovered":
        ctl.streamer?.onEvent(ev)
        if (d.busy === false && ctl.streamer) {
          const reason = d.reason === "aborted" ? "aborted" : d.reason === "error" ? "error" : "done"
          void ctl.streamer.finish(reason)
          ctl.streamer = undefined
          this.setState(thread, ctl, "idle")
        }
        return
      case "connector.exit":
        void this.ended(thread, ctl, true)
        return
      case "connector.closed":
        void this.ended(thread, ctl, false)
        return
    }
  }

  /** The thread's child is gone; the mapping stays, so the next message resumes it. */
  private async ended(thread: ThreadRef, ctl: Controller, unexpected: boolean): Promise<void> {
    if (this.controllers.get(thread) === ctl) this.controllers.delete(thread)
    ctl.unsubscribe()
    const streamer = ctl.streamer
    ctl.streamer = undefined
    await this.opts.approvals.cancelThread(thread)
    if (streamer)
      await streamer.finish(
        unexpected ? "error" : "aborted",
        unexpected ? "The session stopped unexpectedly." : undefined,
      )
    this.setState(thread, ctl, "released")
    if (unexpected && !this.closed) {
      this.addTail(thread, "error", "The session stopped unexpectedly.")
      await this.postCard(
        thread,
        {
          title: "The session stopped",
          tone: "danger",
          body: [
            {
              type: "markdown",
              text: "Amira stopped unexpectedly. Send a message to continue; the session resumes.",
            },
          ],
          fallbackText: "Amira stopped unexpectedly. Send a message to continue; the session resumes.",
        },
        ctl.post,
      )
    }
  }

  private async postCard(thread: ThreadRef, card: Card, post?: PostOptions): Promise<void> {
    try {
      await this.opts.adapter.post(
        thread,
        this.opts.adapter.capabilities.cards ? card : card.fallbackText,
        post,
      )
    } catch (error) {
      this.log.warn("could not post", { error: errorMessage(error) })
    }
  }

  isActive(thread: ThreadRef): boolean {
    return this.controllers.has(thread)
  }

  /** Stops the thread's current turn. */
  async stop(thread: ThreadRef): Promise<void> {
    const ctl = this.controllers.get(thread)
    if (ctl?.session.busy) await ctl.session.abort()
  }

  /** `new`: forget the thread's session; the next message starts a fresh one. */
  async reset(thread: ThreadRef): Promise<void> {
    await this.release(thread)
    const record = this.opts.threads.get(thread)
    if (record) this.opts.threads.update(thread, { sessionId: undefined, lastTurnAt: undefined })
  }

  /** Closes the thread's child but keeps the mapping (resumed with --resume later). */
  async release(thread: ThreadRef): Promise<void> {
    const ctl = this.controllers.get(thread)
    if (ctl?.session.busy) await ctl.session.abort().catch(() => {})
    await this.opts.backend.release(thread)
  }

  /** The `status` chat command's reply. */
  statusText(thread: ThreadRef): string {
    const record = this.opts.threads.get(thread)
    const ctl = this.controllers.get(thread)
    const lines = [
      `Session: ${record?.sessionId ?? "none yet"}`,
      `Working directory: ${record?.cwd ?? this.opts.gate.cwdFor(chatOf(thread))}`,
      `State: ${ctl ? (ctl.session.busy ? "working" : ctl.state === "blocked" ? "waiting for an answer" : "idle") : record ? "released (resumes on the next message)" : "not started"}`,
      `Open requests: ${this.opts.approvals.pendingCount(thread)}`,
    ]
    return redact(lines.join("\n"), this.secrets())
  }

  list(): ThreadInfo[] {
    const active = new Map(this.opts.backend.active().map((a) => [a.thread, a]))
    return this.opts.threads.list().map((r) => {
      const ctl = this.controllers.get(r.thread)
      const a = active.get(r.thread)
      return { ...r, state: ctl?.state ?? "released", ...(a?.pid !== undefined ? { pid: a.pid } : {}) }
    })
  }

  async close(): Promise<void> {
    this.closed = true
    for (const ctl of this.controllers.values()) {
      if (ctl.streamer) await ctl.streamer.finish("aborted").catch(() => {})
      ctl.streamer = undefined
    }
  }
}
