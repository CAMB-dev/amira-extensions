/**
 * Event payloads (as EventDispatcher hands them over: header and event fields merged into one
 * object) → Inbound (spec §12.2). Pure functions; the adapter supplies context and lookups.
 */
import type { ChatType, InboundAction, InboundMembership, InboundMessage } from "../../core/types.ts"
import { parseMessageText, type RawMessage } from "./mentions.ts"
import { CHAT_ROOT, DM_ROOT, encodeLarkThread, larkChatKey } from "./refs.ts"

export interface ReceiveEvent {
  event_id?: string
  create_time?: string
  sender?: {
    sender_id?: { open_id?: string; user_id?: string; union_id?: string }
    sender_type?: string
    tenant_key?: string
  }
  message: RawMessage
}

export interface CardActionEvent {
  event_id?: string
  operator?: { open_id?: string; user_id?: string; union_id?: string; tenant_key?: string }
  token?: string
  action?: { tag?: string; name?: string; value?: unknown; option?: string; form_value?: unknown }
  host?: string
  context?: { open_message_id?: string; open_chat_id?: string; url?: string }
}

export interface MembershipEvent {
  event_id?: string
  create_time?: string
  chat_id?: string
  name?: string
  operator_id?: { open_id?: string; user_id?: string; union_id?: string }
}

export interface InboundContext {
  appId: string
  botOpenId?: string
  now?: () => number
}

export function chatTypeOf(raw: string | undefined): ChatType {
  return raw === "p2p" ? "dm" : "group"
}

/** Accepts seconds, milliseconds or microseconds (event headers differ); falls back to now. */
export function toMs(value: unknown, now: number): number {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : Number.NaN
  if (!Number.isFinite(n) || n <= 0) return now
  if (n > 1e15) return Math.floor(n / 1000)
  if (n > 1e11) return n
  return n * 1000
}

export function threadForMessage(
  appId: string,
  m: Pick<RawMessage, "chat_id" | "chat_type" | "message_id" | "root_id">,
): string {
  if (chatTypeOf(m.chat_type) === "dm") return encodeLarkThread(appId, m.chat_id, DM_ROOT)
  // Group: the root of the thread, or the message itself when it starts one. Topic groups are
  // expected to carry root_id too (unverified, spec §17.4 item 6).
  return encodeLarkThread(appId, m.chat_id, m.root_id || m.message_id)
}

export function toInboundMessage(ev: ReceiveEvent, ctx: InboundContext): InboundMessage {
  const now = ctx.now?.() ?? Date.now()
  const m = ev.message
  const chatType = chatTypeOf(m.chat_type)
  const parsed = parseMessageText(m, ctx.botOpenId)
  const thread = threadForMessage(ctx.appId, m)
  const senderOpenId = ev.sender?.sender_id?.open_id ?? ""
  return {
    kind: "message",
    thread,
    chat: larkChatKey(ctx.appId, m.chat_id),
    chatType,
    at: toMs(m.create_time ?? ev.create_time, now),
    msg: { thread, id: m.message_id },
    from: {
      platform: "lark",
      userId: senderOpenId,
      isBot: ev.sender?.sender_type === "app" || (Boolean(ctx.botOpenId) && senderOpenId === ctx.botOpenId),
    },
    text: parsed.text,
    mentionsBot: parsed.mentionsBot,
    isThreadRoot: !m.root_id,
    raw: ev,
  }
}

/**
 * Button values are sent as {a: actionId, v: value} (cards.ts). Older or hand-made cards may send a
 * string or another object; keep whatever we can.
 */
export function decodeActionValue(action: CardActionEvent["action"]): { actionId: string; value?: string } {
  let v = action?.value
  if (typeof v === "string") {
    const s = v
    try {
      const parsed = JSON.parse(s)
      if (parsed && typeof parsed === "object") v = parsed
    } catch {
      return { actionId: action?.name ?? "", value: s }
    }
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>
    if (typeof o.a === "string")
      return {
        actionId: o.a,
        value: typeof o.v === "string" ? o.v : o.v === undefined ? undefined : JSON.stringify(o.v),
      }
    return { actionId: action?.name ?? "", value: JSON.stringify(o) }
  }
  return { actionId: action?.name ?? "", value: v === undefined || v === null ? undefined : String(v) }
}

export function toInboundAction(
  ev: CardActionEvent,
  ctx: InboundContext,
  where: { thread: string; chatType: ChatType },
): InboundAction {
  const now = ctx.now?.() ?? Date.now()
  const chatId = ev.context?.open_chat_id ?? ""
  const { actionId, value } = decodeActionValue(ev.action)
  return {
    kind: "action",
    thread: where.thread,
    chat: larkChatKey(ctx.appId, chatId),
    chatType: where.chatType,
    // The click just happened; the callback header time is not reliably in ms.
    at: now,
    msg: { thread: where.thread, id: ev.context?.open_message_id ?? "" },
    from: { platform: "lark", userId: ev.operator?.open_id ?? "" },
    actionId,
    value,
  }
}

export function toInboundMembership(
  ev: MembershipEvent,
  ctx: InboundContext,
  joined: boolean,
): InboundMembership {
  const now = ctx.now?.() ?? Date.now()
  const chatId = ev.chat_id ?? ""
  const by = ev.operator_id?.open_id
  return {
    kind: "membership",
    thread: encodeLarkThread(ctx.appId, chatId, CHAT_ROOT),
    chat: larkChatKey(ctx.appId, chatId),
    chatType: "group",
    at: toMs(ev.create_time, now),
    joined,
    by: by ? { platform: "lark", userId: by } : undefined,
  }
}
