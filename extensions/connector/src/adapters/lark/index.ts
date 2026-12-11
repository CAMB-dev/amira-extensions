/**
 * createLarkAdapter (spec §12): Feishu / Lark as a PlatformAdapter.
 *
 * Loading this module loads @larksuiteoapi/node-sdk (via ws.ts). The TUI must only import
 * register.ts and auth.ts; the hub imports this.
 */
import {
  ACTION_REPLY_BUDGET_MS,
  type AdapterHealth,
  type Capabilities,
  type ChatType,
  ConnectorError,
  type Content,
  type Identity,
  type InboundHandler,
  type MessageRef,
  type PlatformAdapter,
  type PostOptions,
  type StreamHandle,
  type StreamView,
  type ThreadRef,
} from "../../core/types.ts"
import { fetchBotInfo, isLarkAppId, type LarkBrand, larkOpenBaseUrl, TenantTokenSource } from "./auth.ts"
import { renderContent, toCallbackResponse } from "./cards.ts"
import {
  type CardActionEvent,
  chatTypeOf,
  type MembershipEvent,
  type ReceiveEvent,
  toInboundAction,
  toInboundMembership,
  toInboundMessage,
} from "./inbound.ts"
import { Seen, TtlLru } from "./lru.ts"
import { DM_ROOT, decodeLarkThread, encodeLarkThread, isMessageRoot } from "./refs.ts"
import { LarkRest, TokenBucket } from "./rest.ts"
import { openLarkStream } from "./stream.ts"
import { type LarkWs, startLarkWs, type WsState } from "./ws.ts"

export type LarkLog = (
  level: "debug" | "info" | "warn" | "error",
  msg: string,
  fields?: Record<string, unknown>,
) => void

export interface LarkAdapterOptions {
  appId: string
  appSecret: string
  brand: LarkBrand
  /** Open platform base URL for REST and the long connection. Default from the brand; tests point it at a fake. */
  domain?: string
  fetch?: typeof fetch
  log?: LarkLog
  /** SDK log level (its output goes through `log`). Default "warn". */
  sdkLogLevel?: "error" | "warn" | "info" | "debug"
  /** Per-chat send rate. Default 4/s with a burst of 4. */
  rateLimit?: { perSecond: number; burst: number }
  /** How long a card click may wait for core's ActionReply. Default ACTION_REPLY_BUDGET_MS (2.5 s). */
  actionBudgetMs?: number
  /** Retry sleep for rate limits (tests). */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/** Reaction emoji_type per state (Feishu emoji list; exact names unverified live, spec §12.3). */
export const REACTION_EMOJI: Record<"ack" | "done" | "error", string> = {
  ack: "OnIt",
  done: "DONE",
  error: "CrossMark",
}

export const LARK_CAPABILITIES: Capabilities = {
  threads: true,
  edit: true,
  cards: true,
  buttons: true,
  stream: "native",
  nativeStreamLimits: { maxMs: 600_000, maxChars: 100_000, elementChars: 30_000 },
  minUpdateIntervalMs: 500,
  // No maxEditsPerMessage: edit() always PATCHes a card, which has no edit cap. The 20-edit limit
  // applies to PUT edits of text/post messages, which this adapter never makes.
  maxTextLength: 100_000,
  files: false,
  reactions: true,
}

const DAY = 24 * 60 * 60 * 1000

export function createLarkAdapter(opts: LarkAdapterOptions): PlatformAdapter & { readonly appId: string } {
  const now = opts.now ?? Date.now
  const log: LarkLog = opts.log ?? (() => {})
  const baseUrl = (opts.domain ?? larkOpenBaseUrl(opts.brand)).replace(/\/+$/, "")
  const tokens = new TenantTokenSource(
    { appId: opts.appId, appSecret: opts.appSecret, brand: opts.brand },
    { baseUrl, fetch: opts.fetch },
  )
  const rl = opts.rateLimit ?? { perSecond: 4, burst: 4 }
  const rest = new LarkRest({
    baseUrl,
    tokens,
    fetch: opts.fetch,
    sleep: opts.sleep,
    bucket: new TokenBucket(rl.perSecond, rl.burst, now, opts.sleep),
  })
  const budget = opts.actionBudgetMs ?? ACTION_REPLY_BUDGET_MS

  let bot: Identity = { platform: "lark", userId: "", isBot: true }
  let health: AdapterHealth = { state: "stopped", since: now() }
  let notes: string[] = []
  let ws: LarkWs | undefined

  const seenMessages = new Seen(10_000, DAY, now)
  const seenEvents = new Seen(10_000, DAY, now)
  /** Messages we posted → where they live (for card clicks). */
  const posted = new TtlLru<{ thread: ThreadRef; chatType: ChatType }>(10_000, 14 * DAY, now)
  /** Chat id → dm/group, learned from inbound messages. */
  const chatTypes = new TtlLru<ChatType>(10_000, 30 * DAY, now)
  const reactions = new TtlLru<string>(10_000, DAY, now)

  function setHealth(state: AdapterHealth["state"], detail?: string) {
    const d = [detail, ...notes].filter(Boolean).join("; ") || undefined
    if (health.state !== state) health = { state, since: now(), lastEventAt: health.lastEventAt, detail: d }
    else health = { ...health, detail: d }
  }

  function note(text: string) {
    if (!notes.includes(text)) notes = [...notes, text].slice(-3)
    setHealth(health.state, health.detail?.split("; ")[0])
    log("warn", text)
  }

  function touch() {
    health = { ...health, lastEventAt: now() }
  }

  function chatTypeForThread(t: { chatId: string; root: string }): ChatType {
    if (t.root === DM_ROOT) return "dm"
    return chatTypes.get(t.chatId) ?? "group"
  }

  async function whereIs(ev: CardActionEvent): Promise<{ thread: ThreadRef; chatType: ChatType }> {
    const msgId = ev.context?.open_message_id ?? ""
    const chatId = ev.context?.open_chat_id ?? ""
    const known = posted.get(msgId)
    if (known) return known
    const chatType = chatTypes.get(chatId) ?? "group"
    if (chatType === "dm") return { thread: encodeLarkThread(opts.appId, chatId, DM_ROOT), chatType }
    // Not one we remember (e.g. sent before a restart): ask the platform for the thread root, briefly.
    let root: string | undefined
    try {
      const got = await Promise.race([
        rest.getMessage(msgId),
        Bun.sleep(Math.min(1000, budget / 2)).then(() => undefined),
      ])
      root = got?.rootId
    } catch (e) {
      log("debug", "card action: message lookup failed", { error: (e as Error).message })
    }
    return { thread: encodeLarkThread(opts.appId, chatId, root ?? msgId), chatType }
  }

  async function send(thread: ThreadRef, content: string, po: PostOptions = {}): Promise<MessageRef> {
    const t = decodeLarkThread(thread)
    if (t.appId !== opts.appId) throw new ConnectorError("not_found", `thread belongs to app ${t.appId}`)
    const replyTo = po.replyTo ?? (isMessageRoot(t.root) ? t.root : undefined)
    const inThread = po.inThread ?? isMessageRoot(t.root)
    const { messageId } = replyTo
      ? await rest.replyMessage(t.chatId, replyTo, "interactive", content, inThread, po.idempotencyKey)
      : await rest.createMessage(t.chatId, "interactive", content, po.idempotencyKey)
    // A reply that opened a topic in the chat: the thread is still the one the caller named.
    posted.set(messageId, { thread, chatType: chatTypeForThread(t) })
    return { thread, id: messageId }
  }

  const adapter = {
    id: "lark",
    appId: opts.appId,
    capabilities: LARK_CAPABILITIES,
    get botIdentity(): Identity {
      return bot
    },

    async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
      if (!isLarkAppId(opts.appId)) {
        setHealth("auth_failed", "App ID should look like cli_ followed by 16 hex characters")
        throw new ConnectorError("auth", "invalid App ID")
      }
      setHealth("connecting")
      try {
        const token = await tokens.get(signal)
        const info = await fetchBotInfo(token, opts.brand, { baseUrl, fetch: opts.fetch, signal })
        bot = { platform: "lark", userId: info.openId, name: info.name, isBot: true }
      } catch (e) {
        const err = e instanceof ConnectorError ? e : new ConnectorError("transient", String(e))
        setHealth(err.kind === "auth" || err.kind === "forbidden" ? "auth_failed" : "stopped", err.message)
        throw err
      }
      if (signal.aborted) {
        setHealth("stopped")
        throw new ConnectorError("transient", "aborted")
      }

      const deliver = (ev: Parameters<InboundHandler>[0]) => {
        queueMicrotask(() => {
          try {
            const r = onInbound(ev)
            if (r)
              r.catch((e: unknown) =>
                log("error", "inbound handler failed", { kind: ev.kind, error: String(e) }),
              )
          } catch (e) {
            log("error", "inbound handler failed", { kind: ev.kind, error: String(e) })
          }
        })
      }

      ws = startLarkWs({
        appId: opts.appId,
        appSecret: opts.appSecret,
        brand: opts.brand,
        domain: opts.domain,
        loggerLevel: opts.sdkLogLevel,
        log: (level, msg) => log(level, `sdk: ${msg}`),
        onState: (s: WsState, detail?: string) => {
          if (s === "failed")
            setHealth(
              /secret|app_?id|credential|10003|1000040343/i.test(detail ?? "")
                ? "auth_failed"
                : "reconnecting",
              detail,
            )
          else setHealth(s)
        },
        handlers: {
          message(data) {
            const ev = data as unknown as ReceiveEvent
            if (!ev.message?.message_id) return
            if (seenEvents.seen(ev.event_id) || seenMessages.seen(ev.message.message_id)) return
            touch()
            chatTypes.set(ev.message.chat_id, chatTypeOf(ev.message.chat_type))
            let inbound: ReturnType<typeof toInboundMessage>
            try {
              inbound = toInboundMessage(ev, { appId: opts.appId, botOpenId: bot.userId, now })
            } catch (e) {
              log("warn", "could not read message event", { error: String(e) })
              return
            }
            log("debug", "message", {
              msgId: inbound.msg.id,
              chatType: inbound.chatType,
              len: inbound.text.length,
            })
            deliver(inbound)
          },
          membership(data, joined) {
            const ev = data as unknown as MembershipEvent
            if (seenEvents.seen(ev.event_id)) return
            touch()
            if (ev.chat_id) chatTypes.set(ev.chat_id, "group")
            deliver(toInboundMembership(ev, { appId: opts.appId, botOpenId: bot.userId, now }, joined))
          },
          async action(data) {
            const started = now()
            const ev = data as unknown as CardActionEvent
            if (seenEvents.seen(ev.event_id)) return undefined
            touch()
            const where = await whereIs(ev)
            const inbound = toInboundAction(ev, { appId: opts.appId, botOpenId: bot.userId, now }, where)
            const left = Math.max(0, budget - (now() - started))
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              const reply = await Promise.race([
                Promise.resolve(onInbound(inbound)),
                new Promise<undefined>((res) => {
                  timer = setTimeout(() => res(undefined), left)
                }),
              ])
              return toCallbackResponse(reply)
            } catch (e) {
              log("error", "card action handler failed", { error: String(e) })
              return undefined
            } finally {
              if (timer) clearTimeout(timer)
            }
          },
        },
      })

      const onAbort = () => {
        ws?.close()
        ws = undefined
        setHealth("stopped")
      }
      signal.addEventListener("abort", onAbort, { once: true })
      try {
        await ws.ready
      } catch (e) {
        signal.removeEventListener("abort", onAbort)
        ws?.close()
        ws = undefined
        const msg = (e as Error).message
        const auth = /secret|app_?id|credential|1000040343/i.test(msg)
        setHealth(auth ? "auth_failed" : "stopped", msg)
        throw new ConnectorError(auth ? "auth" : "transient", `long connection: ${msg}`)
      }
    },

    health(): AdapterHealth {
      return { ...health }
    },

    async post(thread: ThreadRef, content: Content, po?: PostOptions): Promise<MessageRef> {
      return send(thread, JSON.stringify(renderContent(content)), po)
    },

    async edit(msg: MessageRef, content: Content): Promise<void> {
      const t = decodeLarkThread(msg.thread)
      await rest.patchMessage(t.chatId, msg.id, JSON.stringify(renderContent(content)))
    },

    async openStream(thread: ThreadRef, initial: StreamView, po?: PostOptions): Promise<StreamHandle> {
      const t = decodeLarkThread(thread)
      return openLarkStream(
        { rest, chatId: t.chatId, send: (content, o) => send(thread, content, o), onFallback: note, now },
        initial,
        po,
      )
    },

    async react(msg: MessageRef, emoji: "ack" | "done" | "error", on: boolean): Promise<void> {
      const t = decodeLarkThread(msg.thread)
      const key = `${msg.id}:${emoji}`
      if (on) {
        if (reactions.get(key)) return
        const id = await rest.addReaction(t.chatId, msg.id, REACTION_EMOJI[emoji])
        if (id) reactions.set(key, id)
        return
      }
      const id = reactions.get(key)
      if (!id) return
      reactions.delete(key)
      await rest.deleteReaction(t.chatId, msg.id, id)
    },
  }
  return adapter
}
