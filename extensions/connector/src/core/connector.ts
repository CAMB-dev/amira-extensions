import type { SessionBackend } from "../sessions/backend.ts"
import type { ChatLog } from "../store/chat-log.ts"
import type { ConfigSource } from "../store/config.ts"
import type { ThreadStore } from "../store/threads.ts"
import { Approvals, type PendingApproval } from "./approvals.ts"
import { HELP_TEXT, parseChatCommand } from "./chat-commands.ts"
import type { Clock } from "./clock.ts"
import { realClock } from "./clock.ts"
import { toLogEntry } from "./collector.ts"
import { ConnectorGate, type PairEntry } from "./gate.ts"
import { errorMessage, type Logger, nullLogger } from "./log.ts"
import { type Notifier, nullNotifier } from "./notifier.ts"
import { ConnectorRouter, type TailEntry, type ThreadInfo, type ThreadState } from "./router.ts"
import { redactingAdapter } from "./safe-adapter.ts"
import { chatOf, userKey } from "./thread-ref.ts"
import type { ActionReply, Inbound, InboundMessage, PlatformAdapter, ThreadRef, UserKey } from "./types.ts"

/** What the connector reports to the hub (HubEvent without seq/at). */
export type ConnectorEvent =
  | { type: "thread"; thread: ThreadRef; state: ThreadState; title?: string }
  | { type: "pair.request"; code: string; name?: string }
  | { type: "claimed"; owner: UserKey; name?: string }
  | { type: "approval"; thread: ThreadRef; id: string; state: PendingApproval["state"] }
  | { type: "log"; level: "info" | "warn" | "error"; text: string }

export type CollectState = "all" | "mentions" | "unknown"
/** With group collection asked for, only @ messages for this long reads as "mentions only". */
export const COLLECT_PROBE_MS = 10 * 60_000

export interface ConnectorStatus {
  sessions: { active: number; busy: number; queued: number; max: number }
  pendingApprovals: number
  pendingPairs: number
  threads: number
  collect: CollectState
}

export interface ConnectorDeps {
  adapter: PlatformAdapter
  backend: SessionBackend
  config: ConfigSource
  store: { threads: ThreadStore; chatLog: ChatLog }
  clock?: Clock
  log?: Logger
  /** Hub start time; older messages (minus a grace) are stale. Default: now. */
  startedAt?: number
  notifier?: Notifier
  /** Exact secret values to mask in everything sent (the app secret). */
  secrets?: () => readonly (string | undefined)[]
  onEvent?: (event: ConnectorEvent) => void
}

export interface Connector {
  onInbound(event: Inbound): Promise<ActionReply | undefined>
  readonly router: ConnectorRouter
  readonly approvals: Approvals
  readonly gate: ConnectorGate
  readonly notifier: Notifier
  status(): ConnectorStatus
  threads(): ThreadInfo[]
  tail(thread: ThreadRef, limit?: number): TailEntry[]
  pairs(): PairEntry[]
  /** Mutes or unmutes a thread (messages are still collected). */
  mute(thread: ThreadRef, muted: boolean): boolean
  close(): Promise<void>
}

/** Assembles gate, router, approvals and streamer around one adapter and one session backend. */
export function createConnector(deps: ConnectorDeps): Connector {
  const clock = deps.clock ?? realClock
  const log = deps.log ?? nullLogger
  const startedAt = deps.startedAt ?? clock.now()
  const emit = (event: ConnectorEvent) => {
    try {
      deps.onEvent?.(event)
    } catch {}
  }
  const secrets = () => deps.secrets?.() ?? []
  const { backend, config } = deps
  // Everything core sends goes through redaction once more, whatever produced it.
  const adapter = redactingAdapter(deps.adapter, secrets)
  const { threads, chatLog } = deps.store

  const gate = new ConnectorGate({
    config,
    startedAt,
    clock,
    botIdentities: () => {
      try {
        return [adapter.botIdentity]
      } catch {
        return []
      }
    },
  })
  const approvals = new Approvals({
    adapter,
    gate,
    clock,
    log,
    secrets,
    timeoutMinutes: () => config.current().sessions.approvalTimeoutMinutes,
    exposureFor: (thread) => gate.exposureFor(chatOf(thread)),
    onChange: (a) => emit({ type: "approval", thread: a.thread, id: a.id, state: a.state }),
  })
  const router = new ConnectorRouter({
    adapter,
    backend,
    threads,
    chatLog,
    gate,
    approvals,
    clock,
    log,
    secrets,
    onThreadState: (thread, state, title) =>
      emit({ type: "thread", thread, state, ...(title ? { title } : {}) }),
  })

  /** Threads already told "I was offline", when they have no record to carry the flag. */
  const offlineTold = new Set<ThreadRef>()
  let sawUnmentionedGroupMessage = false
  let closed = false

  const reply = async (e: InboundMessage, text: string) => {
    try {
      await adapter.post(e.thread, text, e.chatType === "group" ? { replyTo: e.msg.id, inThread: true } : {})
    } catch (error) {
      log.warn("could not reply", { error: errorMessage(error) })
    }
  }

  async function onMessage(e: InboundMessage): Promise<void> {
    const claim = gate.tryClaim(e)
    if (claim === "claimed") {
      const owner = userKey(e.from)
      log.info("owner claimed", { owner })
      emit({ type: "claimed", owner, ...(e.from.name ? { name: e.from.name } : {}) })
      await reply(e, "Done: you are now this Amira bot's owner. Send a message here to start.")
      return
    }
    if (claim === "rejected") {
      await reply(e, "That claim code is not valid or has expired. Create a new one on the local machine.")
      return
    }

    const record = threads.get(e.thread)
    const decision = gate.onMessage(e, record !== undefined, record?.muted === true)
    const allowed = gate.isAllowed(userKey(e.from))
    if (decision.record) chatLog.append(chatOf(e.thread), toLogEntry(e, allowed))
    if (e.chatType === "group" && !e.mentionsBot && decision.reason !== "self" && decision.reason !== "bot")
      sawUnmentionedGroupMessage = true
    log.info("message", {
      thread: e.thread,
      chars: e.text.length,
      msgId: e.msg.id,
      respond: decision.respond,
      reason: decision.reason,
    })

    if (decision.reason === "stale") {
      // Tell once per thread, and only where it would have been answered.
      const would = gate.onMessage({ ...e, at: clock.now() }, record !== undefined, record?.muted === true)
      const told = record?.offlineNoticeSent || offlineTold.has(e.thread)
      if (would.respond && !told) {
        if (record) threads.update(e.thread, { offlineNoticeSent: true })
        else offlineTold.add(e.thread)
        await reply(e, "I was offline when this was sent, so it was not handled. Please send it again.")
      }
      return
    }

    if (decision.pairing) {
      const { code, fresh } = gate.requestPairing(e.from)
      if (fresh) {
        emit({ type: "pair.request", code, ...(e.from.name ? { name: e.from.name } : {}) })
        await reply(
          e,
          `You are not on this bot's allowlist yet. Ask its owner to approve pairing code ${code} on their computer (amira connector pair approve ${code}).`,
        )
      }
      return
    }

    const command = parseChatCommand(e.text)
    // Answers count from allowed people only (approvers are checked again per request); a
    // stranger's `yes <id>` is collected like any other message and gets no reply.
    if (command?.name === "answer" && (allowed || gate.isApprover(userKey(e.from)))) {
      const text = await approvals.handleText(e.thread, e.from, command.verb, command.id)
      await reply(e, text)
      return
    }
    if (!decision.respond) return

    if (approvals.awaitingText(e.thread) && (await approvals.takeInput(e.thread, e.from, e.text))) {
      threads.update(e.thread, { lastCollectedAt: e.at, lastActiveAt: clock.now() })
      return
    }

    // Chat commands act only for allowlisted people (spec 15.2). In a group open to everyone,
    // anyone else's "stop" or "new" is an ordinary message: it must not end someone's session.
    switch (allowed ? command?.name : undefined) {
      case "help":
        await reply(e, HELP_TEXT)
        return
      case "stop":
        await router.stop(e.thread)
        await reply(e, router.isActive(e.thread) ? "Stopping." : "Nothing is running.")
        return
      case "new":
        await router.reset(e.thread)
        await reply(e, "Started over: the next message opens a new session.")
        return
      case "status":
        await reply(e, router.statusText(e.thread))
        return
    }
    await router.handle(e, decision)
  }

  async function onInbound(event: Inbound): Promise<ActionReply | undefined> {
    if (closed) return undefined
    try {
      switch (event.kind) {
        case "message":
          await onMessage(event)
          return undefined
        case "action":
          return approvals.handleAction(event)
        case "membership":
          log.info(event.joined ? "added to a chat" : "removed from a chat", { chat: event.chat })
          if (!event.joined)
            for (const r of threads.list())
              if (r.chat === event.chat) await router.release(r.thread).catch(() => {})
          return undefined
        case "reaction":
          return undefined
      }
    } catch (error) {
      log.error("inbound event failed", { kind: event.kind, error: errorMessage(error) })
      emit({ type: "log", level: "error", text: `Handling a ${event.kind} failed: ${errorMessage(error)}` })
      return event.kind === "action" ? { toast: { text: "Something went wrong.", tone: "error" } } : undefined
    }
  }

  function collect(): CollectState {
    const lark = config.current().platforms.lark
    if (lark && !lark.collectGroupMessages) return "mentions"
    if (sawUnmentionedGroupMessage) return "all"
    return clock.now() - startedAt < COLLECT_PROBE_MS ? "unknown" : "mentions"
  }

  return {
    onInbound,
    router,
    approvals,
    gate,
    notifier: deps.notifier ?? nullNotifier,
    status() {
      const active = backend.active()
      return {
        sessions: {
          active: active.length,
          busy: active.filter((a) => a.busy).length,
          queued: backend.queued(),
          max: backend.max,
        },
        pendingApprovals: approvals.pendingCount(),
        pendingPairs: gate.listPairs().length,
        threads: threads.list().length,
        collect: collect(),
      }
    },
    threads: () => router.list(),
    tail: (thread, limit) => router.tail(thread, limit),
    pairs: () => gate.listPairs(),
    mute(thread, muted) {
      return threads.update(thread, { muted: muted || undefined }) !== undefined
    },
    async close() {
      if (closed) return
      closed = true
      approvals.close()
      await router.close()
      await backend.close()
      threads.flush()
    },
  }
}
