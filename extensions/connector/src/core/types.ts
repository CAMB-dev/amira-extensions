/**
 * Frozen contract types (connector phase-1 spec section 2). Builders B and C import these and never
 * edit them; changes go through the core owner first.
 */
// ---------- 标识 ----------
/** 不透明、可序列化、可往返。格式见 §3。 */
export type ThreadRef = string
/** 一个聊天（群或私聊），不含话题部分。"lark:<appId>:<chatId>" */
export type ChatKey = string
/** "lark:ou_xxx"：平台前缀 + 平台用户 ID。白名单、审批人都用这个。 */
export type UserKey = string

export interface MessageRef {
  thread: ThreadRef
  id: string // 平台消息 ID（飞书 om_xxx）
}

export interface Identity {
  platform: string // "lark" | "fake" | ...
  userId: string // 飞书 open_id
  name?: string
  isBot?: boolean
}

export type ChatType = "dm" | "group"

// ---------- 入站 ----------
export interface InboundBase {
  thread: ThreadRef
  chat: ChatKey
  chatType: ChatType
  /** 平台给的消息时间（ms），用于丢弃离线期间的旧消息。 */
  at: number
}

export interface InboundMessage extends InboundBase {
  kind: "message"
  msg: MessageRef
  from: Identity
  /** 已把 @ 占位符换成 "@名字"、去掉对 bot 自己的 @ 之后的纯文本。 */
  text: string
  mentionsBot: boolean
  /** CHANGED: 显式区分“这条消息开启了新话题”还是“已有话题里的回复”。 */
  isThreadRoot: boolean
  attachments?: AttachmentRef[]
  chatName?: string
  raw?: unknown
}

export interface ActionReply {
  toast?: { text: string; tone?: "info" | "success" | "warning" | "error" }
  /** 用它替换被点击的卡片（飞书：回调响应里的 card）。 */
  card?: Card
}

export interface InboundAction extends InboundBase {
  kind: "action"
  msg: MessageRef
  from: Identity
  /** Button.id */
  actionId: string
  /** Button.value，原样回传（core 只放短 id）。 */
  value?: string
}

export interface InboundMembership extends InboundBase {
  kind: "membership"
  joined: boolean // bot 被拉进 / 移出群
  by?: Identity
}

/** Phase 1 不处理 reaction，保留类型以便以后加。 */
export interface InboundReaction extends InboundBase {
  kind: "reaction"
  msg: MessageRef
  from: Identity
  emoji: string
  added: boolean
}

export type Inbound = InboundMessage | InboundAction | InboundMembership | InboundReaction

/**
 * CHANGED: 草图里 action 带 reply 回调；这里改成处理函数的返回值。
 * 适配器对 kind === "action" 会 await 返回值，最多 ACTION_REPLY_BUDGET_MS，超时就空响应 ack；
 * 其它 kind 适配器不等待（立即 ack，core 异步处理）。
 */
export type InboundHandler = (event: Inbound) => Promise<ActionReply | undefined> | undefined
export const ACTION_REPLY_BUDGET_MS = 2500

export interface AttachmentRef {
  name: string
  mime?: string
  size?: number
  fetch(): Promise<Uint8Array>
}

// ---------- 出站内容 ----------
export type Content = string /* markdown */ | Card

export interface Card {
  title?: string
  tone?: "info" | "ok" | "warn" | "danger"
  body: Block[]
  actions?: Button[]
  /** 不支持卡片时的降级文字，也用作通知摘要。必填。 */
  fallbackText: string
}

export type Block =
  | { type: "markdown"; text: string }
  | { type: "code"; text: string; lang?: string }
  | { type: "fields"; items: { label: string; value: string }[] }
  | { type: "context"; text: string }

export interface Button {
  id: string
  label: string
  value?: string
  style?: "primary" | "danger" | "default"
  url?: string
}

// ---------- 流式（CHANGED: 快照式，不是增量式） ----------
/**
 * 每次 update 传完整快照。理由：飞书 CardKit 和 edit 降级都要求发全文；
 * 以后 Slack appendStream 由适配器内部做 diff。
 */
export interface StreamView {
  /** 回复正文（markdown），完整内容。 */
  text: string
  /** 工具 / 子任务状态行，按出现顺序。 */
  tasks: StreamTask[]
  /** 顶部一行状态，如“思考中”“运行 bash”。 */
  status?: string
}

export interface StreamTask {
  id: string
  title: string
  state: "running" | "done" | "error"
  detail?: string
}

export interface StreamFinal {
  outcome: "done" | "error" | "aborted" | "continued"
  /** 收起后显示的一行摘要（飞书 settings.summary）。 */
  summary: string
}

export interface StreamHandle {
  readonly msg: MessageRef
  /** 由 core 节流后调用；适配器只管发，不再节流。 */
  update(view: StreamView): Promise<void>
  finish(view: StreamView, final: StreamFinal): Promise<void>
  /** 原生流开始时间，供 core 判断 10 分钟滚动。 */
  readonly startedAt: number
}

// ---------- 能力 ----------
export interface Capabilities {
  threads: boolean
  edit: boolean
  cards: boolean
  buttons: boolean
  stream: "native" | "edit" | "none"
  /** 飞书：maxMs 600_000，maxChars 100_000，elementChars 30_000 */
  nativeStreamLimits?: { maxMs: number; maxChars: number; elementChars?: number }
  /** core 两次 update 之间的最小间隔。 */
  minUpdateIntervalMs: number
  /** edit 模式下每条消息最多编辑次数（飞书 20）；没有上限就不填。 */
  maxEditsPerMessage?: number
  maxTextLength: number
  files: boolean
  reactions: boolean
}

// ---------- 适配器 ----------
export interface PostOptions {
  /** 回复某条消息；飞书在群里会配合 inThread 用 reply_in_thread。 */
  replyTo?: string
  /** 第一次回复群里的 @ 时开新话题。 */
  inThread?: boolean
  /** 幂等键（飞书 uuid）。 */
  idempotencyKey?: string
}

export interface PlatformAdapter {
  readonly id: string // "lark" | "fake"
  readonly capabilities: Capabilities
  /** start() resolve 之后才可读。 */
  readonly botIdentity: Identity
  /** 建连、断线重连、3 秒 ack、按消息 ID 去重。resolve = 首次连上；signal abort = 关闭。 */
  start(onInbound: InboundHandler, signal: AbortSignal): Promise<void>
  /** 连接状态，供 hub status。 */
  health(): AdapterHealth
  post(thread: ThreadRef, content: Content, opts?: PostOptions): Promise<MessageRef>

  // 可选；缺失时 core 降级（见 §7.4）
  edit?(msg: MessageRef, content: Content): Promise<void>
  openStream?(thread: ThreadRef, initial: StreamView, opts?: PostOptions): Promise<StreamHandle>
  react?(msg: MessageRef, emoji: "ack" | "done" | "error", on: boolean): Promise<void>
  upload?(thread: ThreadRef, file: { name: string; data: Uint8Array; mime?: string }): Promise<MessageRef>
  /** 给某个用户开私聊，用于配对回复、homeChannel。 */
  openDM?(user: Identity): Promise<ThreadRef>
  // Phase 4 才用：fetchHistory? / search?，Phase 1 不定义。
}

export interface AdapterHealth {
  state: "connecting" | "connected" | "reconnecting" | "auth_failed" | "stopped"
  since: number
  lastEventAt?: number
  detail?: string
}

export class ConnectorError extends Error {
  constructor(
    readonly kind:
      | "rate_limited"
      | "too_long"
      | "forbidden"
      | "not_found"
      | "transient"
      | "unsupported"
      | "auth",
    message: string,
    readonly retryAfterMs?: number,
    readonly platformCode?: number | string,
  ) {
    super(message)
  }
}

export type Exposure = "summary" | "full" | "link-only"
