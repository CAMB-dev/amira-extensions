import type { SessionEvent } from "../sessions/backend.ts"
import type { Clock } from "./clock.ts"
import { realClock, sleep } from "./clock.ts"
import { contentToText, oneLine, truncate } from "./content.ts"
import { errorMessage, type Logger, nullLogger } from "./log.ts"
import { redact } from "./redact.ts"
import {
  type Card,
  ConnectorError,
  type Content,
  type Exposure,
  type MessageRef,
  type PlatformAdapter,
  type PostOptions,
  type StreamFinal,
  type StreamHandle,
  type StreamTask,
  type StreamView,
  type ThreadRef,
} from "./types.ts"

export const NATIVE_INTERVAL_MS = 500
export const EDIT_INTERVAL_MS = 1500
/** Native streams roll over this long before the platform's limit (Feishu: 10 min → 9 min). */
export const NATIVE_TIME_MARGIN_MS = 60_000
/** Edits kept in reserve per message: the closing "continued" edit, and one spare. */
export const EDIT_RESERVE = 2
const DEFAULT_BACKOFF_MS = 1000
const MAX_FINAL_RETRIES = 3

export type StreamMode = "native" | "edit" | "none" | "summary"

const TONES: Record<StreamFinal["outcome"], Card["tone"]> = {
  done: "ok",
  continued: "info",
  aborted: "warn",
  error: "danger",
}

/** Text of a tool result: its text blocks joined. */
export function resultText(result: unknown): string {
  const r = result as { content?: unknown } | undefined
  if (!r || typeof r !== "object") return ""
  if (typeof r.content === "string") return r.content
  if (!Array.isArray(r.content)) return ""
  return r.content
    .map((b) =>
      b && typeof b === "object" && (b as { type?: string }).type === "text"
        ? String((b as { text?: unknown }).text ?? "")
        : "",
    )
    .join("")
}

/** "bash · ls -la": the tool and the most telling argument, cleaned and cut to 60 characters. */
export function taskTitle(name: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {}
  for (const key of [
    "title",
    "description",
    "command",
    "cmd",
    "path",
    "file_path",
    "filePath",
    "pattern",
    "url",
    "query",
    "prompt",
  ]) {
    const value = a[key]
    if (typeof value === "string" && value.trim()) return `${name} · ${oneLine(redact(value), 60)}`
  }
  return name
}

function taskLine(task: StreamTask): string {
  const mark = task.state === "running" ? "⏳" : task.state === "done" ? "✓" : "✗"
  const detail = task.detail ? `\n  ${task.detail.replace(/\n/g, "\n  ")}` : ""
  return `${mark} ${task.title}${detail}`
}

export interface RenderOptions {
  cards: boolean
  secrets?: readonly (string | undefined)[]
  final?: StreamFinal
}

/** A stream view as a message: a card (status, tasks, reply) or, without cards, plain text. */
export function renderView(view: StreamView, opts: RenderOptions): Content {
  const r = (t: string) => redact(t, opts.secrets ?? [])
  const body: Card["body"] = []
  if (view.status && !opts.final) body.push({ type: "context", text: r(view.status) })
  if (view.tasks.length) body.push({ type: "markdown", text: r(view.tasks.map(taskLine).join("\n")) })
  if (view.text) body.push({ type: "markdown", text: r(view.text) })
  if (opts.final?.summary && opts.final.outcome !== "done")
    body.push({ type: "context", text: r(opts.final.summary) })
  if (!body.length) body.push({ type: "context", text: "…" })
  const card: Card = {
    tone: opts.final ? TONES[opts.final.outcome] : "info",
    body,
    fallbackText: r(truncate(view.text || view.status || opts.final?.summary || "…", 500)),
  }
  return opts.cards ? card : contentToText(card)
}

export interface StreamerOptions {
  adapter: PlatformAdapter
  thread: ThreadRef
  post?: PostOptions
  exposure: Exposure
  clock?: Clock
  log?: Logger
  /** Exact secret values to mask (the app secret). */
  secrets?: () => readonly (string | undefined)[]
}

/**
 * Streams one turn's reply into the chat (spec 7): native streams, edits of a placeholder, or one
 * message at the end; throttled, merged while a send is in flight or backing off after a rate
 * limit, and rolled over to a new message before platform limits.
 */
export class Streamer {
  readonly mode: StreamMode
  /** Everything of the turn so far. */
  readonly view: StreamView = { text: "", tasks: [], status: "Thinking…" }
  /** Messages this turn produced, in order. */
  readonly messages: MessageRef[] = []
  private readonly clock: Clock
  private readonly log: Logger
  private readonly startedAt: number
  private offset = 0
  private taskFloor = 0
  private handle?: StreamHandle
  private editMsg?: MessageRef
  private edits = 0
  private ready: Promise<void> = Promise.resolve()
  private flight: Promise<void> = Promise.resolve()
  private inFlight = false
  private dirty = false
  private timer: unknown
  /** Fires the time-based roll-over of a native stream even when no event arrives. */
  private rollTimer: unknown
  /** Characters of the current message's reply the platform has accepted. */
  private shown = 0
  private lastSentAt = 0
  private backoffUntil = 0
  private finished = false
  private finishing = false
  private actualMode: StreamMode

  constructor(private readonly opts: StreamerOptions) {
    this.clock = opts.clock ?? realClock
    this.log = opts.log ?? nullLogger
    this.startedAt = this.clock.now()
    const caps = opts.adapter.capabilities
    this.mode =
      opts.exposure === "link-only"
        ? "summary"
        : caps.stream === "native" && opts.adapter.openStream
          ? "native"
          : (caps.stream === "native" || caps.stream === "edit") && opts.adapter.edit
            ? "edit"
            : "none"
    this.actualMode = this.mode
  }

  private get caps() {
    return this.opts.adapter.capabilities
  }

  private get interval(): number {
    const base = this.actualMode === "native" ? NATIVE_INTERVAL_MS : EDIT_INTERVAL_MS
    return Math.max(this.caps.minUpdateIntervalMs, base)
  }

  private secrets() {
    return this.opts.secrets?.() ?? []
  }

  private render(view: StreamView, final?: StreamFinal): Content {
    return renderView(view, { cards: this.caps.cards, secrets: this.secrets(), ...(final ? { final } : {}) })
  }

  private redactView(view: StreamView): StreamView {
    const s = this.secrets()
    return {
      text: redact(view.text, s),
      tasks: view.tasks.map((t) => ({
        ...t,
        title: redact(t.title, s),
        ...(t.detail ? { detail: redact(t.detail, s) } : {}),
      })),
      ...(view.status ? { status: redact(view.status, s) } : {}),
    }
  }

  /** What the current message shows: the reply from where it starts, and its tasks. */
  private segment(): StreamView {
    return {
      text: this.view.text.slice(this.offset),
      tasks: this.view.tasks.slice(this.taskFloor),
      ...(this.view.status ? { status: this.view.status } : {}),
    }
  }

  /** Opens the message the turn streams into (call at turn.start). */
  start(): Promise<void> {
    this.ready = this.open().catch((error) => {
      this.log.warn("could not open the reply stream", { error: errorMessage(error) })
      this.actualMode = this.actualMode === "native" && this.opts.adapter.edit ? "edit" : "none"
      if (this.actualMode === "edit")
        return this.open().catch(() => {
          this.actualMode = "none"
        })
    })
    return this.ready
  }

  private async open(): Promise<void> {
    const seg = this.segment()
    if (this.actualMode === "native") {
      this.handle = await this.opts.adapter.openStream!(
        this.opts.thread,
        this.redactView(seg),
        this.opts.post,
      )
      this.messages.push(this.handle.msg)
      this.armRollTimer()
    } else if (this.actualMode === "edit") {
      this.editMsg = await this.opts.adapter.post(this.opts.thread, this.render(seg), this.opts.post)
      this.edits = 0
      this.messages.push(this.editMsg)
    }
    this.shown = seg.text.length
    this.lastSentAt = this.clock.now()
  }

  /**
   * The platform closes a native stream at its time limit whether or not anything changed (a
   * turn waiting for approval, a long tool): flush before then, so the roll-over happens while
   * the old stream can still be closed.
   */
  private armRollTimer(): void {
    this.clearRollTimer()
    const limits = this.caps.nativeStreamLimits
    if (!limits || !this.handle || this.finishing) return
    const at = this.handle.startedAt + limits.maxMs - NATIVE_TIME_MARGIN_MS
    this.rollTimer = this.clock.setTimeout(
      () => {
        this.rollTimer = undefined
        this.dirty = true
        this.schedule()
      },
      Math.max(0, at - this.clock.now()),
    )
  }

  private clearRollTimer(): void {
    if (this.rollTimer === undefined) return
    this.clock.clearTimeout(this.rollTimer)
    this.rollTimer = undefined
  }

  /** Applies one session event of the turn. */
  onEvent(e: SessionEvent): void {
    if (this.finished) return
    const d = e.data
    switch (e.type) {
      case "message.delta":
        if (d.kind === "text" && typeof d.text === "string") {
          this.view.text += d.text
          if (this.view.status === "Thinking…" || this.view.status?.startsWith("Running"))
            this.view.status = "Writing…"
        } else return
        break
      case "tool.execute.start": {
        const name = String(d.name ?? "tool")
        this.view.tasks.push({
          id: String(d.toolCallId ?? name),
          title: taskTitle(name, d.args as Record<string, unknown>),
          state: "running",
        })
        this.view.status = `Running ${name}`
        break
      }
      case "tool.execute.end": {
        const task = this.view.tasks.find((t) => t.id === String(d.toolCallId))
        if (!task) return
        const result = d.result as { isError?: boolean } | undefined
        task.state = result?.isError || d.rejected ? "error" : "done"
        if (this.opts.exposure === "full") {
          const text = resultText(d.result)
          if (text) task.detail = truncate(redact(text, this.secrets()), 300)
        }
        this.view.status = "Thinking…"
        break
      }
      case "subagent.start":
        this.view.tasks.push({
          id: String(d.childSessionId),
          title: `agent · ${oneLine(String(d.title ?? d.role ?? "sub-agent"), 60)}`,
          state: "running",
        })
        break
      case "subagent.end": {
        const task = this.view.tasks.find((t) => t.id === String(d.childSessionId))
        if (!task) return
        task.state = d.error || d.status === "error" || d.status === "failed" ? "error" : "done"
        break
      }
      case "ui.request":
        this.view.status = d.source === "approval" ? "Waiting for approval" : "Waiting for an answer"
        break
      case "ui.resolved":
        this.view.status = "Thinking…"
        break
      case "connector.recovered":
        if (typeof d.text === "string" && d.text.length >= this.view.text.length) this.view.text = d.text
        break
      default:
        return
    }
    this.changed()
  }

  private changed(): void {
    if (this.actualMode === "summary" || this.actualMode === "none" || this.finishing) return
    this.dirty = true
    this.schedule()
  }

  private schedule(): void {
    if (this.inFlight || this.timer !== undefined || this.finishing || !this.dirty) return
    const at = Math.max(this.lastSentAt + this.interval, this.backoffUntil)
    const wait = at - this.clock.now()
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = undefined
        this.flight = this.flush()
      },
      Math.max(0, wait),
    )
  }

  private async flush(): Promise<void> {
    if (!this.dirty || this.finishing) return
    this.inFlight = true
    this.dirty = false
    try {
      await this.ready
      await this.rolloverIfNeeded()
      const seg = this.segment()
      if (this.actualMode === "native" && this.handle) {
        await this.handle.update(this.redactView(seg))
        this.shown = seg.text.length
      } else if (this.actualMode === "edit" && this.editMsg) {
        await this.opts.adapter.edit!(this.editMsg, this.render(seg))
        this.edits++
        this.shown = seg.text.length
      }
    } catch (error) {
      this.onSendError(error)
    } finally {
      this.lastSentAt = this.clock.now()
      this.inFlight = false
      this.schedule()
    }
  }

  private onSendError(error: unknown): void {
    if (error instanceof ConnectorError && error.kind === "rate_limited") {
      this.backoffUntil = this.clock.now() + (error.retryAfterMs ?? DEFAULT_BACKOFF_MS)
      this.dirty = true // The latest snapshot goes out after the backoff.
      this.log.warn("rate limited; backing off", { retryAfterMs: error.retryAfterMs })
    } else {
      this.log.warn("stream update failed", { error: errorMessage(error) })
    }
  }

  /** Characters one message may hold before rolling over (native: 90% of maxChars / an element). */
  private charLimit(): number {
    if (this.actualMode === "native") {
      const l = this.caps.nativeStreamLimits
      if (!l) return Number.POSITIVE_INFINITY
      return Math.min(Math.floor(l.maxChars * 0.9), l.elementChars ?? Number.POSITIVE_INFINITY)
    }
    return Math.floor(this.caps.maxTextLength * 0.9)
  }

  private needsRollover(): { cut: number } | undefined {
    const segLen = this.view.text.length - this.offset
    const limit = this.charLimit()
    if (segLen >= limit) return { cut: limit }
    if (this.actualMode === "native" && this.handle) {
      const l = this.caps.nativeStreamLimits
      if (l && this.clock.now() - this.handle.startedAt >= l.maxMs - NATIVE_TIME_MARGIN_MS)
        return { cut: segLen }
    }
    if (this.actualMode === "edit" && this.caps.maxEditsPerMessage !== undefined) {
      if (this.edits >= this.caps.maxEditsPerMessage - EDIT_RESERVE) return { cut: segLen }
    }
    return undefined
  }

  /** Closes the current message as "continued" and opens a new one for the rest. */
  private async rolloverIfNeeded(): Promise<void> {
    for (let guard = 0; guard < 50; guard++) {
      const need = this.needsRollover()
      if (!need) return
      const closing: StreamView = {
        text: this.view.text.slice(this.offset, this.offset + need.cut),
        tasks: this.view.tasks.slice(this.taskFloor),
      }
      const final: StreamFinal = { outcome: "continued", summary: "(continued below)" }
      let cut = need.cut
      try {
        if (this.actualMode === "native" && this.handle)
          await this.handle.finish(this.redactView(closing), final)
        else if (this.actualMode === "edit" && this.editMsg)
          await this.opts.adapter.edit!(this.editMsg, this.render(closing, final))
      } catch (error) {
        // A rate limit is retried as it is (backoff, or finish's retries). Anything else (the
        // platform already closed the stream at its time limit, the message is gone) would fail
        // the same way on every later flush: leave the old message as it last was and carry
        // what it never showed into the new one.
        if (error instanceof ConnectorError && error.kind === "rate_limited") throw error
        this.log.warn("could not close the message; continuing in a new one", {
          error: errorMessage(error),
        })
        cut = Math.min(this.shown, need.cut)
      }
      this.offset += cut
      // Finished tasks stay with the message that showed them; running ones move on.
      const running = this.view.tasks.slice(this.taskFloor).filter((t) => t.state === "running")
      this.view.tasks.splice(
        this.taskFloor,
        this.view.tasks.length - this.taskFloor,
        ...this.view.tasks.slice(this.taskFloor).filter((t) => t.state !== "running"),
        ...running,
      )
      this.taskFloor = this.view.tasks.length - running.length
      await this.open()
    }
  }

  private summary(outcome: StreamFinal["outcome"]): string {
    const first = oneLine(redact(this.view.text, this.secrets()), 100)
    if (outcome === "aborted") return first ? `Stopped · ${first}` : "Stopped"
    if (outcome === "error") return first ? `Failed · ${first}` : "Failed"
    return first || "Done"
  }

  /** Closes the turn (call at turn.end, or when the session ended). */
  async finish(outcome: Exclude<StreamFinal["outcome"], "continued">, error?: string): Promise<void> {
    if (this.finished || this.finishing) return
    this.finishing = true
    this.clearRollTimer()
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer)
      this.timer = undefined
    }
    await this.flight
    await this.ready
    if (error && outcome === "error")
      this.view.text += `${this.view.text ? "\n\n" : ""}**Error:** ${oneLine(error, 300)}`
    delete this.view.status
    const final: StreamFinal = { outcome, summary: this.summary(outcome) }
    try {
      await this.withRetry(async () => {
        if (this.actualMode === "summary") return void (await this.postSummary(outcome))
        if (this.actualMode === "native" || this.actualMode === "edit") {
          // Only size matters at the end: no further edits follow.
          this.edits = Number.NEGATIVE_INFINITY
          await this.rolloverIfNeeded()
        }
        const view = await this.fitFinal(this.segment())
        if (this.actualMode === "native" && this.handle)
          await this.handle.finish(this.redactView(view), final)
        else if (this.actualMode === "edit" && this.editMsg)
          await this.opts.adapter.edit!(this.editMsg, this.render(view, final))
        else
          this.messages.push(
            await this.opts.adapter.post(this.opts.thread, this.render(view, final), this.opts.post),
          )
      })
    } catch (err) {
      this.log.error("could not finish the reply", { error: errorMessage(err) })
    } finally {
      this.finished = true
    }
  }

  /** A final reply longer than the platform takes: cut, with the whole text attached if possible. */
  private async fitFinal(view: StreamView): Promise<StreamView> {
    const max = this.caps.maxTextLength
    if (view.text.length <= max) return view
    const adapter = this.opts.adapter
    if (adapter.upload && this.caps.files) {
      try {
        const data = new TextEncoder().encode(redact(this.view.text, this.secrets()))
        const msg = await adapter.upload(this.opts.thread, { name: "reply.md", data, mime: "text/markdown" })
        this.messages.push(msg)
        return { ...view, text: truncate(view.text, max - 60, "…\n\n(The full reply is attached.)") }
      } catch (error) {
        this.log.warn("could not attach the full reply", { error: errorMessage(error) })
      }
    }
    return { ...view, text: truncate(view.text, max - 30, "…\n\n(truncated)") }
  }

  /** link-only: one short line at the end, no live stream. */
  private async postSummary(outcome: StreamFinal["outcome"]): Promise<void> {
    const secs = Math.max(1, Math.round((this.clock.now() - this.startedAt) / 1000))
    const label = outcome === "done" ? "Done" : outcome === "aborted" ? "Stopped" : "Failed"
    const excerpt = truncate(redact(this.view.text.trim(), this.secrets()), 300)
    const text = `${label} · ${secs}s${excerpt ? `\n\n${excerpt}` : ""}`
    this.messages.push(await this.opts.adapter.post(this.opts.thread, text, this.opts.post))
  }

  private async withRetry(fn: () => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn()
      } catch (error) {
        if (
          !(error instanceof ConnectorError && error.kind === "rate_limited") ||
          attempt >= MAX_FINAL_RETRIES
        )
          throw error
        await sleep(this.clock, error.retryAfterMs ?? DEFAULT_BACKOFF_MS)
      }
    }
  }

  get done(): boolean {
    return this.finished
  }
}
