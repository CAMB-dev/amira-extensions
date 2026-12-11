import { contentToText } from "../../core/content.ts"
import { chatKey, decodeThread, dmThread, encodeThread } from "../../core/thread-ref.ts"
import {
  type ActionReply,
  type AdapterHealth,
  type Capabilities,
  ConnectorError,
  type Content,
  type Identity,
  type Inbound,
  type InboundAction,
  type InboundHandler,
  type InboundMessage,
  type MessageRef,
  type PlatformAdapter,
  type PostOptions,
  type StreamFinal,
  type StreamHandle,
  type StreamView,
  type ThreadRef,
} from "../../core/types.ts"

/** Everything the fake adapter was asked to do, in order. */
export type FakeOp =
  | { op: "post"; thread: ThreadRef; msg: MessageRef; content: Content; opts?: PostOptions }
  | { op: "edit"; msg: MessageRef; content: Content }
  | { op: "stream.open"; thread: ThreadRef; msg: MessageRef; view: StreamView; opts?: PostOptions }
  | { op: "stream.update"; msg: MessageRef; view: StreamView }
  | { op: "stream.finish"; msg: MessageRef; view: StreamView; final: StreamFinal }
  | { op: "react"; msg: MessageRef; emoji: "ack" | "done" | "error"; on: boolean }
  | { op: "upload"; thread: ThreadRef; msg: MessageRef; name: string; size: number }

/** A message as it now reads in the fake chat (after edits / stream updates). */
export interface FakeMessage {
  msg: MessageRef
  thread: ThreadRef
  content: Content | StreamView
  kind: "post" | "stream" | "upload"
  opts?: PostOptions
  edits: number
  final?: StreamFinal
}

export const FAKE_CAPABILITIES: Capabilities = {
  threads: true,
  edit: true,
  cards: true,
  buttons: true,
  stream: "native",
  nativeStreamLimits: { maxMs: 600_000, maxChars: 100_000, elementChars: 30_000 },
  minUpdateIntervalMs: 0,
  maxEditsPerMessage: 20,
  maxTextLength: 100_000,
  files: true,
  reactions: true,
}

export type FakeFailOp =
  | "post"
  | "edit"
  | "stream.open"
  | "stream.update"
  | "stream.finish"
  | "upload"
  | "any"

export interface FakeAdapterOptions {
  capabilities?: Partial<Capabilities>
  /** Leaves out optional methods, to test core fallbacks. */
  without?: ("edit" | "openStream" | "react" | "upload" | "openDM")[]
  workspace?: string
  bot?: Partial<Identity>
  now?: () => number
}

export interface FakeAdapter extends PlatformAdapter {
  readonly ops: FakeOp[]
  /** Messages by id, as they read now. */
  readonly messages: Map<string, FakeMessage>
  /** Every message in post order. */
  readonly sent: FakeMessage[]
  readonly workspace: string
  /** Delivers an inbound event as the platform would; resolves with the handler's reply. */
  inject(e: Inbound): Promise<ActionReply | undefined>
  /** The next call of `op` (or any) fails with this error kind. */
  failNext(kind: ConnectorError["kind"], retryAfterMs?: number, op?: FakeFailOp): void
  setHealth(state: AdapterHealth["state"], detail?: string): void
  // Builders for inbound events:
  dm(
    user: Partial<Identity> & { userId: string },
    text: string,
    extra?: Partial<InboundMessage>,
  ): InboundMessage
  group(
    chat: string,
    user: Partial<Identity> & { userId: string },
    text: string,
    extra?: Partial<InboundMessage> & { root?: string; mention?: boolean },
  ): InboundMessage
  click(
    msg: MessageRef,
    user: Partial<Identity> & { userId: string },
    actionId: string,
    value?: string,
  ): InboundAction
  /** Text of a message as a person would read it. */
  textOf(m: FakeMessage): string
}

/** An in-memory platform for tests and local demos. Thread refs: fake:<workspace>:<chat>:<root>. */
export function createFakeAdapter(options: FakeAdapterOptions = {}): FakeAdapter {
  const workspace = options.workspace ?? "ws"
  const now = options.now ?? Date.now
  const capabilities: Capabilities = { ...FAKE_CAPABILITIES, ...options.capabilities }
  const without = new Set(options.without ?? [])
  const botIdentity: Identity = {
    platform: "fake",
    userId: "bot",
    name: "Amira",
    isBot: true,
    ...options.bot,
  }
  const ops: FakeOp[] = []
  const messages = new Map<string, FakeMessage>()
  const sent: FakeMessage[] = []
  const failures: { kind: ConnectorError["kind"]; retryAfterMs?: number; op: FakeFailOp }[] = []
  let handler: InboundHandler | undefined
  let health: AdapterHealth = { state: "stopped", since: now() }
  let seq = 0
  const nextId = (prefix: string) => `${prefix}_${++seq}`

  const maybeFail = (op: FakeFailOp) => {
    const i = failures.findIndex((f) => f.op === op || f.op === "any")
    if (i < 0) return
    const [f] = failures.splice(i, 1)
    throw new ConnectorError(f!.kind, `fake ${op} failed: ${f!.kind}`, f!.retryAfterMs)
  }

  const record = (m: FakeMessage) => {
    messages.set(m.msg.id, m)
    sent.push(m)
  }

  const adapter: FakeAdapter = {
    id: "fake",
    capabilities,
    botIdentity,
    ops,
    messages,
    sent,
    workspace,

    async start(onInbound, signal) {
      handler = onInbound
      health = { state: "connected", since: now() }
      signal.addEventListener("abort", () => {
        health = { state: "stopped", since: now() }
        handler = undefined
      })
    },

    health: () => health,

    async post(thread, content, opts) {
      maybeFail("post")
      const msg = { thread, id: nextId("om") }
      ops.push({ op: "post", thread, msg, content, ...(opts ? { opts } : {}) })
      record({ msg, thread, content, kind: "post", edits: 0, ...(opts ? { opts } : {}) })
      return msg
    },

    async inject(e) {
      if (!handler) throw new Error("fake adapter not started")
      const result = handler(e)
      return result ? await result : undefined
    },

    failNext(kind, retryAfterMs, op = "any") {
      failures.push({ kind, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), op })
    },

    setHealth(state, detail) {
      health = { state, since: now(), ...(detail ? { detail } : {}) }
    },

    dm(user, text, extra = {}) {
      const chat = `dm_${user.userId}`
      const id = nextId("in")
      const thread = dmThread("fake", workspace, chat)
      return {
        kind: "message",
        thread,
        chat: chatKey("fake", workspace, chat),
        chatType: "dm",
        at: now(),
        msg: { thread, id },
        from: { platform: "fake", ...user },
        text,
        mentionsBot: false,
        isThreadRoot: true,
        ...extra,
      }
    },

    group(chat, user, text, extra = {}) {
      const { root, mention, ...rest } = extra
      const id = nextId("in")
      const thread = encodeThread({ platform: "fake", workspace, chat, root: root ?? id })
      return {
        kind: "message",
        thread,
        chat: chatKey("fake", workspace, chat),
        chatType: "group",
        at: now(),
        msg: { thread, id },
        from: { platform: "fake", ...user },
        text,
        mentionsBot: mention ?? false,
        isThreadRoot: root === undefined,
        chatName: chat,
        ...rest,
      }
    },

    click(msg, user, actionId, value) {
      const p = decodeThread(msg.thread)
      return {
        kind: "action",
        thread: msg.thread,
        chat: chatKey(p.platform, p.workspace, p.chat),
        chatType: p.root === "dm" ? "dm" : "group",
        at: now(),
        msg,
        from: { platform: "fake", ...user },
        actionId,
        ...(value !== undefined ? { value } : {}),
      }
    },

    textOf(m) {
      const c = m.content
      if (typeof c === "string") return c
      if ("body" in c) return contentToText(c)
      return [c.status, ...c.tasks.map((t) => `${t.state} ${t.title}`), c.text].filter(Boolean).join("\n")
    },
  }

  if (!without.has("edit"))
    adapter.edit = async (msg, content) => {
      maybeFail("edit")
      const m = messages.get(msg.id)
      if (!m) throw new ConnectorError("not_found", "no such message")
      if (capabilities.maxEditsPerMessage !== undefined && m.edits >= capabilities.maxEditsPerMessage)
        throw new ConnectorError("forbidden", "edit limit reached")
      ops.push({ op: "edit", msg, content })
      m.content = content
      m.edits++
    }

  if (!without.has("openStream"))
    adapter.openStream = async (thread, initial, opts) => {
      maybeFail("stream.open")
      const msg = { thread, id: nextId("om") }
      const startedAt = now()
      ops.push({ op: "stream.open", thread, msg, view: structuredClone(initial), ...(opts ? { opts } : {}) })
      const m: FakeMessage = {
        msg,
        thread,
        content: structuredClone(initial),
        kind: "stream",
        edits: 0,
        ...(opts ? { opts } : {}),
      }
      record(m)
      let closed = false
      const handle: StreamHandle = {
        msg,
        startedAt,
        async update(view) {
          if (closed) throw new ConnectorError("unsupported", "stream already finished")
          maybeFail("stream.update")
          ops.push({ op: "stream.update", msg, view: structuredClone(view) })
          m.content = structuredClone(view)
          m.edits++
        },
        async finish(view, final) {
          if (closed) throw new ConnectorError("unsupported", "stream already finished")
          maybeFail("stream.finish")
          closed = true
          ops.push({ op: "stream.finish", msg, view: structuredClone(view), final })
          m.content = structuredClone(view)
          m.final = final
        },
      }
      return handle
    }

  if (!without.has("react"))
    adapter.react = async (msg, emoji, on) => {
      ops.push({ op: "react", msg, emoji, on })
    }

  if (!without.has("upload"))
    adapter.upload = async (thread, file) => {
      maybeFail("upload")
      const msg = { thread, id: nextId("om") }
      ops.push({ op: "upload", thread, msg, name: file.name, size: file.data.length })
      record({ msg, thread, content: `[file ${file.name}]`, kind: "upload", edits: 0 })
      return msg
    }

  if (!without.has("openDM"))
    adapter.openDM = async (user) => dmThread("fake", workspace, `dm_${user.userId}`)

  return adapter
}
