import { randomBytes } from "node:crypto"
import type { ChatSession } from "../sessions/backend.ts"
import type { Clock } from "./clock.ts"
import { realClock } from "./clock.ts"
import { contentToText, oneLine, truncate } from "./content.ts"
import type { Gate } from "./gate.ts"
import { errorMessage, type Logger, nullLogger } from "./log.ts"
import { redact } from "./redact.ts"
import { userKey } from "./thread-ref.ts"
import type {
  ActionReply,
  Block,
  Button,
  Card,
  Content,
  Exposure,
  Identity,
  InboundAction,
  MessageRef,
  PlatformAdapter,
  PostOptions,
  ThreadRef,
} from "./types.ts"

export interface PendingApproval {
  /** 8-character base32 id; the only thing a button value carries. */
  id: string
  thread: ThreadRef
  /** The child's ui.request id. */
  requestId: string
  kind: "approval" | "confirm" | "select" | "input"
  tool?: string
  createdAt: number
  /** createdAt + approvalTimeoutMinutes (default 30). */
  expiresAt: number
  cardMsg?: MessageRef
  state: "pending" | "answering" | "answered" | "expired" | "cancelled"
  answeredBy?: Identity
  answer?: unknown
}

export const MAX_SELECT_BUTTONS = 6
export const PREVIEW_MAX = 1500
export const MESSAGE_MAX = 2000
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567"

export function shortId(): string {
  const bytes = randomBytes(8)
  let out = ""
  for (const b of bytes) out += BASE32[b & 31]
  return out
}

interface AskQuestionLike {
  question: string
  header?: string
  options?: { label: string; description?: string }[]
  multiSelect?: boolean
}

interface Entry extends PendingApproval {
  session: ChatSession
  title: string
  message?: string
  preview?: string
  options?: string[]
  questions?: AskQuestionLike[]
  answers?: { selected: string[]; other?: string }[]
  /** Answered by replying with text in the thread (inputs, long selects, ask). */
  byText: boolean
  timer?: unknown
  post?: PostOptions
  cwd?: string
}

export interface RequestContext {
  post?: PostOptions
  cwd?: string
}

export interface ApprovalsOptions {
  adapter: PlatformAdapter
  gate: Gate
  clock?: Clock
  log?: Logger
  timeoutMinutes: () => number
  exposureFor: (thread: ThreadRef) => Exposure
  secrets?: () => readonly (string | undefined)[]
  /** Every state change, for hub events. */
  onChange?: (approval: PendingApproval) => void
}

const VERB_VALUE: Record<string, unknown> = {
  approve: true,
  always: "always",
  deny: false,
  yes: true,
  no: false,
}
const TEXT_VERBS: Record<string, string> = { yes: "approve", always: "always", no: "deny" }

function hhmm(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

/** Text of a ui.request preview (ToolLine[]): a diff keeps its +/- markers. */
function previewText(preview: unknown): string | undefined {
  if (!Array.isArray(preview) || !preview.length) return undefined
  return preview
    .map((line) => {
      const l = line as { kind?: string; text?: unknown }
      const text = String(l.text ?? "")
      return l.kind === "diff-add"
        ? `+${text}`
        : l.kind === "diff-remove"
          ? `-${text}`
          : l.kind === "diff-context"
            ? ` ${text}`
            : text
    })
    .join("\n")
}

/**
 * Questions the thread's session asks (spec 6): tool approvals and the model's own questions,
 * as cards with buttons or as text, answered by approvers from the same thread; the first answer
 * wins, and nobody answering in time denies.
 */
export class Approvals {
  private readonly byId = new Map<string, Entry>()
  private readonly clock: Clock
  private readonly log: Logger

  constructor(private readonly opts: ApprovalsOptions) {
    this.clock = opts.clock ?? realClock
    this.log = opts.log ?? nullLogger
  }

  private get caps() {
    return this.opts.adapter.capabilities
  }

  private r(text: string): string {
    return redact(text, this.opts.secrets?.() ?? [])
  }

  list(): PendingApproval[] {
    return [...this.byId.values()]
      .filter((e) => e.state === "pending" || e.state === "answering")
      .map((e) => this.public(e))
  }

  pendingCount(thread?: ThreadRef): number {
    return this.list().filter((a) => !thread || a.thread === thread).length
  }

  get(id: string): PendingApproval | undefined {
    const e = this.byId.get(id)
    return e && this.public(e)
  }

  private public(e: Entry): PendingApproval {
    const {
      session: _s,
      title: _t,
      message: _m,
      preview: _p,
      options: _o,
      questions: _q,
      answers: _a,
      byText: _b,
      timer: _ti,
      post: _po,
      cwd: _c,
      ...rest
    } = e
    return { ...rest }
  }

  private changed(e: Entry): void {
    try {
      this.opts.onChange?.(this.public(e))
    } catch {}
  }

  /** A ui.request from the thread's session. */
  async onRequest(
    thread: ThreadRef,
    session: ChatSession,
    data: Record<string, unknown>,
    ctx: RequestContext = {},
  ) {
    const requestId = String(data.requestId ?? "")
    if (!requestId) return
    const kind = String(data.kind)
    const title = oneLine(this.r(String(data.title ?? "Question")), 200)
    const unsupported =
      (kind === "input" && data.secret === true) || !["confirm", "select", "input", "ask"].includes(kind)
    if (unsupported) {
      // Forms, secrets, diff reviews and settings cannot be answered from a chat.
      try {
        await session.respond(requestId, null)
      } catch (error) {
        this.log.warn("could not cancel an unsupported question", { error: errorMessage(error) })
      }
      await this.post(
        thread,
        `“${title}” needs an answer on the local machine; it was cancelled here.`,
        ctx.post,
      )
      return
    }
    const now = this.clock.now()
    const isApproval = data.source === "approval" && kind === "confirm"
    const entry: Entry = {
      id: this.newId(),
      thread,
      requestId,
      kind: isApproval ? "approval" : kind === "ask" ? "input" : (kind as "confirm" | "select" | "input"),
      createdAt: now,
      expiresAt: now + this.opts.timeoutMinutes() * 60_000,
      state: "pending",
      session,
      title,
      byText: false,
      ...(ctx.post ? { post: ctx.post } : {}),
      ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
    }
    if (isApproval) {
      const m = /^Allow (.+)\?$/.exec(String(data.title ?? ""))
      if (m) entry.tool = m[1]
    }
    if (typeof data.message === "string") entry.message = data.message
    const preview = previewText(data.preview)
    if (preview) entry.preview = preview
    if (kind === "select" && Array.isArray(data.options)) {
      entry.options = data.options.map(String)
      entry.byText = entry.options.length > MAX_SELECT_BUTTONS || !this.caps.buttons
    }
    if (kind === "input") entry.byText = true
    if (kind === "ask") {
      entry.questions = Array.isArray(data.questions) ? (data.questions as AskQuestionLike[]) : []
      entry.answers = []
      entry.byText = true
      if (!entry.questions.length) {
        await session.respond(requestId, null).catch(() => {})
        return
      }
    }
    this.byId.set(entry.id, entry)
    entry.timer = this.clock.setTimeout(() => void this.expire(entry), entry.expiresAt - now)
    try {
      entry.cardMsg = await this.opts.adapter.post(thread, this.card(entry), ctx.post)
    } catch (error) {
      this.log.error("could not post a question card", { error: errorMessage(error) })
    }
    this.changed(entry)
  }

  private newId(): string {
    let id: string
    do id = shortId()
    while (this.byId.has(id))
    return id
  }

  private context(e: Entry): Block {
    const parts = [
      e.cwd,
      `request ${e.id}`,
      `valid for ${Math.round((e.expiresAt - e.createdAt) / 60_000)} minutes`,
    ]
    return { type: "context", text: this.r(parts.filter(Boolean).join(" · ")) }
  }

  private details(e: Entry): Block[] {
    const linkOnly = this.opts.exposureFor(e.thread) === "link-only"
    const blocks: Block[] = []
    if (e.message) {
      const text = linkOnly ? (e.message.split("\n")[0] ?? "") : e.message
      if (text.trim()) blocks.push({ type: "markdown", text: truncate(this.r(text), MESSAGE_MAX) })
    }
    if (linkOnly) {
      if (e.preview || e.message) blocks.push({ type: "context", text: "Details are on the local machine." })
    } else if (e.preview) blocks.push({ type: "code", text: truncate(this.r(e.preview), PREVIEW_MAX) })
    return blocks
  }

  private currentQuestion(e: Entry): AskQuestionLike | undefined {
    return e.questions?.[e.answers?.length ?? 0]
  }

  /** The open question's card (or text when the platform has no cards). */
  private card(e: Entry): Content {
    const body: Block[] = [...this.details(e)]
    const actions: Button[] = []
    let fallback: string
    const id = e.id
    if (e.kind === "approval") {
      if (this.caps.buttons)
        actions.push(
          { id: "approve", label: "Allow once", value: id, style: "primary" },
          { id: "always", label: "Always allow this session", value: id },
          { id: "deny", label: "Deny", value: id, style: "danger" },
        )
      fallback = `${e.title} Reply \`yes ${id}\`, \`always ${id}\` or \`no ${id}\`.`
    } else if (e.kind === "confirm") {
      if (this.caps.buttons)
        actions.push(
          { id: "yes", label: "Yes", value: id, style: "primary" },
          { id: "no", label: "No", value: id },
        )
      fallback = `${e.title} Reply \`yes ${id}\` or \`no ${id}\`.`
    } else if (e.kind === "select") {
      const options = e.options ?? []
      if (!e.byText)
        for (const [i, o] of options.entries())
          actions.push({ id: `opt:${i}`, label: truncate(this.r(o), 40), value: id })
      else body.push({ type: "markdown", text: options.map((o, i) => `${i + 1}. ${this.r(o)}`).join("\n") })
      fallback = e.byText
        ? `${e.title} Reply in this thread with the number of your choice.`
        : `${e.title} ${options.map((o, i) => `${i + 1}. ${o}`).join("  ")}`
    } else {
      const q = this.currentQuestion(e)
      if (q) {
        const n = (e.answers?.length ?? 0) + 1
        const total = e.questions?.length ?? 1
        body.push({ type: "markdown", text: this.r(`${total > 1 ? `(${n}/${total}) ` : ""}${q.question}`) })
        if (q.options?.length)
          body.push({
            type: "markdown",
            text: q.options
              .map(
                (o, i) => `${i + 1}. ${this.r(o.label)}${o.description ? ` — ${this.r(o.description)}` : ""}`,
              )
              .join("\n"),
          })
      }
      fallback = `${e.title} Reply in this thread to answer${q?.options?.length ? " (a number, or your own words)" : ""}.`
    }
    if (e.byText && e.kind !== "select")
      body.push({ type: "context", text: "Reply in this thread to answer." })
    body.push(this.context(e))
    const card: Card = {
      title: e.title,
      tone: e.kind === "approval" ? "warn" : "info",
      body,
      ...(actions.length ? { actions } : {}),
      fallbackText: this.r(fallback),
    }
    return this.caps.cards ? card : `${contentToText(card)}\n\n${card.fallbackText}`
  }

  /** The card once it is closed: no buttons, and who answered (or why it closed). */
  private closedCard(e: Entry, line: string, tone: Card["tone"]): Content {
    const reason = e.message
      ? this.details(e)
          .filter((b) => b.type === "markdown")
          .slice(0, 1)
      : []
    const card: Card = {
      title: e.title,
      tone,
      body: [...reason, { type: "context", text: this.r(line) }],
      fallbackText: this.r(`${e.title} ${line}`),
    }
    return this.caps.cards ? card : contentToText(card)
  }

  private answerLine(e: Entry, verb: string, by: Identity, answer: unknown): string {
    const who = by.name ?? by.userId
    const at = hhmm(this.clock.now())
    if (e.kind === "approval") {
      const what =
        verb === "approve" ? "Allowed once" : verb === "always" ? "Allowed for this session" : "Denied"
      return `${what} by ${who} · ${at}`
    }
    if (typeof answer === "boolean") return `${answer ? "Yes" : "No"} — answered by ${who} · ${at}`
    return `Answered by ${who} · ${at}`
  }

  private async post(thread: ThreadRef, content: Content, post?: PostOptions): Promise<void> {
    try {
      await this.opts.adapter.post(thread, typeof content === "string" ? this.r(content) : content, post)
    } catch (error) {
      this.log.warn("could not post", { error: errorMessage(error) })
    }
  }

  private async editCard(e: Entry, content: Content): Promise<void> {
    if (!e.cardMsg || !this.opts.adapter.edit || !this.caps.edit) return
    try {
      await this.opts.adapter.edit(e.cardMsg, content)
    } catch (error) {
      this.log.warn("could not update a question card", { error: errorMessage(error) })
    }
  }

  /**
   * Checks a click or a text answer (spec 6.4 steps 1–4). Returns the entry when this answer
   * wins, with its state moved to "answering"; otherwise the reason to show.
   */
  private claim(id: string, thread: ThreadRef, from: Identity): Entry | string {
    const e = this.byId.get(id)
    if (!e || e.state === "expired" || e.state === "cancelled" || e.expiresAt <= this.clock.now())
      return "This request is no longer valid."
    if (e.thread !== thread) return "This request belongs to another thread."
    // Who may answer is checked on every click, as if it were still open: the state is next.
    if (!this.opts.gate.canApprove(userKey(from), { ...this.public(e), state: "pending" }))
      return e.kind === "approval"
        ? "Only approvers can approve this."
        : "You are not allowed to answer this."
    if (e.state !== "pending") {
      const by = e.answeredBy ? (e.answeredBy.name ?? e.answeredBy.userId) : "someone else"
      return `Already handled by ${by}.`
    }
    e.state = "answering"
    e.answeredBy = from
    return e
  }

  /** Sends the answer to the child; on failure (already gone there) marks the card invalid. */
  private deliver(e: Entry, value: unknown): void {
    e.answer = value
    if (e.timer !== undefined) this.clock.clearTimeout(e.timer)
    this.changed(e)
    void e.session.respond(e.requestId, value).then(
      () => {
        e.state = "answered"
        this.changed(e)
      },
      async (error) => {
        e.state = "expired"
        this.changed(e)
        this.log.warn("answer not delivered", { error: errorMessage(error) })
        await this.editCard(e, this.closedCard(e, "This request is no longer valid.", "warn"))
      },
    )
  }

  private valueFor(e: Entry, actionId: string): unknown {
    if (actionId.startsWith("opt:")) return e.options?.[Number(actionId.slice(4))]
    return VERB_VALUE[actionId]
  }

  /** A button click (spec 6.4); must return within the platform's 3 seconds. */
  handleAction(a: InboundAction): ActionReply {
    const id = a.value ?? ""
    const known = this.byId.get(id)
    if (known && known.kind !== "approval" && known.kind !== "confirm" && !a.actionId.startsWith("opt:"))
      return { toast: { text: "This button does not answer this request.", tone: "warning" } }
    if (known?.kind === "approval" && !["approve", "always", "deny"].includes(a.actionId))
      return { toast: { text: "This button does not answer this request.", tone: "warning" } }
    const claimed = this.claim(id, a.thread, a.from)
    if (typeof claimed === "string") return { toast: { text: claimed, tone: "warning" } }
    const value = this.valueFor(claimed, a.actionId)
    if (value === undefined) {
      claimed.state = "pending"
      delete claimed.answeredBy
      return { toast: { text: "This button does not answer this request.", tone: "warning" } }
    }
    this.deliver(claimed, value)
    const line = this.answerLine(claimed, a.actionId, a.from, value)
    const denied = value === false
    const card = this.closedCard(claimed, line, denied ? "danger" : "ok")
    return {
      toast: {
        text: claimed.kind === "approval" ? (denied ? "Denied" : "Approved") : "Answered",
        tone: denied ? "warning" : "success",
      },
      ...(typeof card === "string" ? {} : { card }),
    }
  }

  /**
   * `yes|always|no <id>` typed in the thread (spec 6.4 step 6). Returns the text to reply with.
   */
  async handleText(
    thread: ThreadRef,
    from: Identity,
    verb: "yes" | "always" | "no",
    id: string,
  ): Promise<string> {
    const known = this.byId.get(id)
    if (known && known.kind !== "approval" && known.kind !== "confirm")
      return "Reply with your answer in this thread instead."
    const action = known?.kind === "confirm" ? (verb === "always" ? "yes" : verb) : TEXT_VERBS[verb]!
    const claimed = this.claim(id, thread, from)
    if (typeof claimed === "string") return claimed
    const value = this.valueFor(claimed, action)
    this.deliver(claimed, value)
    const line = this.answerLine(claimed, action, from, value)
    await this.editCard(claimed, this.closedCard(claimed, line, value === false ? "danger" : "ok"))
    return line
  }

  /** Whether a question in this thread waits for a text reply. */
  awaitingText(thread: ThreadRef): boolean {
    return [...this.byId.values()].some((e) => e.thread === thread && e.state === "pending" && e.byText)
  }

  /**
   * A message in a thread whose session waits for a typed answer: the next message from someone
   * allowed to answer is the answer. Returns true when it was used as one.
   */
  async takeInput(thread: ThreadRef, from: Identity, text: string): Promise<boolean> {
    const e = [...this.byId.values()].find((x) => x.thread === thread && x.state === "pending" && x.byText)
    if (!e || e.expiresAt <= this.clock.now()) return false
    if (!this.opts.gate.canApprove(userKey(from), this.public(e))) return false
    const reply = text.trim()
    if (e.kind === "select") {
      const n = Number(reply)
      const option = Number.isInteger(n)
        ? e.options?.[n - 1]
        : e.options?.find((o) => o.toLowerCase() === reply.toLowerCase())
      if (option === undefined) {
        await this.post(thread, `Reply with a number from 1 to ${e.options?.length ?? 0}.`, e.post)
        return true
      }
      return this.finishText(e, from, option)
    }
    if (e.questions) {
      const q = this.currentQuestion(e)!
      const labels = q.options?.map((o) => o.label) ?? []
      const picks = reply.split(/[,，\s]+/).filter(Boolean)
      const chosen = picks.every((p) => /^\d+$/.test(p) && labels[Number(p) - 1] !== undefined)
        ? picks.map((p) => labels[Number(p) - 1]!)
        : labels.filter((l) => l.toLowerCase() === reply.toLowerCase())
      const single = !q.multiSelect && chosen.length > 1 ? chosen.slice(0, 1) : chosen
      e.answers!.push(single.length ? { selected: single } : { selected: [], other: reply })
      if (e.answers!.length < e.questions.length) {
        // Next question: a fresh card, the old one closes.
        await this.editCard(e, this.closedCard(e, `Answered by ${from.name ?? from.userId}`, "ok"))
        try {
          e.cardMsg = await this.opts.adapter.post(thread, this.card(e), e.post)
        } catch (error) {
          this.log.warn("could not post the next question", { error: errorMessage(error) })
        }
        return true
      }
      return this.finishText(e, from, e.answers)
    }
    return this.finishText(e, from, reply)
  }

  private async finishText(e: Entry, from: Identity, value: unknown): Promise<boolean> {
    e.state = "answering"
    e.answeredBy = from
    this.deliver(e, value)
    await this.editCard(e, this.closedCard(e, this.answerLine(e, "answer", from, value), "ok"))
    return true
  }

  /** ui.resolved from the child: closes a card still open (e.g. the turn was aborted). */
  async onResolved(requestId: string): Promise<void> {
    for (const e of this.byId.values()) {
      if (e.requestId !== requestId || e.state !== "pending") continue
      e.state = "cancelled"
      if (e.timer !== undefined) this.clock.clearTimeout(e.timer)
      this.changed(e)
      await this.editCard(e, this.closedCard(e, "Cancelled.", "warn"))
    }
  }

  /** Nobody answered in time: approvals and confirms are denied (not interrupted), others cancelled. */
  private async expire(e: Entry): Promise<void> {
    if (e.state !== "pending") return
    e.state = "expired"
    this.changed(e)
    const value = e.kind === "approval" || e.kind === "confirm" ? false : null
    try {
      await e.session.respond(e.requestId, value)
    } catch (error) {
      this.log.warn("could not deny an expired request", { error: errorMessage(error) })
    }
    const minutes = Math.round((e.expiresAt - e.createdAt) / 60_000)
    await this.editCard(
      e,
      this.closedCard(
        e,
        `No one answered in ${minutes} minutes; ${value === false ? "denied" : "cancelled"}.`,
        "warn",
      ),
    )
  }

  /** The thread's session ended: its open questions are void. */
  async cancelThread(thread: ThreadRef): Promise<void> {
    for (const e of this.byId.values()) {
      if (e.thread !== thread || (e.state !== "pending" && e.state !== "answering")) continue
      e.state = "cancelled"
      if (e.timer !== undefined) this.clock.clearTimeout(e.timer)
      this.changed(e)
      await this.editCard(
        e,
        this.closedCard(e, "The session ended; this request is no longer valid.", "warn"),
      )
    }
  }

  /** Drops closed entries older than a day (their buttons then read as invalid). */
  prune(): void {
    const cutoff = this.clock.now() - 24 * 60 * 60_000
    for (const [id, e] of this.byId)
      if (e.state !== "pending" && e.state !== "answering" && e.createdAt < cutoff) this.byId.delete(id)
  }

  close(): void {
    for (const e of this.byId.values()) if (e.timer !== undefined) this.clock.clearTimeout(e.timer)
  }
}
