/**
 * Test helpers for builder C. The fake adapter / connector here are LOCAL STUBS of builder A's
 * adapters/fake and createConnector (spec §17.1), kept minimal so the hub can be tested before
 * A's code lands. Integration replaces them with A's real fake in test/e2e.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type {
  AdapterHealth,
  Capabilities,
  Content,
  Identity,
  Inbound,
  InboundHandler,
  InboundMessage,
  MessageRef,
  PlatformAdapter,
  ThreadRef,
} from "../../src/core/types.ts"
import type { HubConnector, HubConnectorDeps, HubOptions, HubSessionBackend } from "../../src/hub/daemon.ts"
import type { HubThreadInfo } from "../../src/hub/results.ts"
import { freshConfig, writeConfig, writeLarkCredentials } from "../../src/hub/store.ts"
import type { ConnectorConfig } from "../../src/store/schema.ts"

export function sandbox() {
  // Short paths keep unix socket names under the limit; never touch the real Amira home.
  const root = mkdtempSync(path.join(os.tmpdir(), "cn-"))
  const home = path.join(root, "h")
  const cwd = path.join(root, "w")
  mkdirSync(home)
  mkdirSync(cwd)
  return { root, home, cwd, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

export const APP_ID = "cli_0123456789abcdef"
export const APP_SECRET = "s3cr3t-app-secret-value-XYZ1"

export function configure(home: string, cwd: string, mutate?: (c: ConnectorConfig) => void): ConnectorConfig {
  const config = freshConfig(cwd)
  config.platforms.lark = { enabled: true, appId: APP_ID, brand: "feishu", collectGroupMessages: true }
  mutate?.(config)
  writeLarkCredentials(home, { appId: APP_ID, appSecret: APP_SECRET, brand: "feishu" })
  return writeConfig(home, config)
}

const CAPS: Capabilities = {
  threads: true,
  edit: true,
  cards: true,
  buttons: true,
  stream: "none",
  minUpdateIntervalMs: 0,
  maxTextLength: 10_000,
  files: false,
  reactions: false,
}

export class StubAdapter implements PlatformAdapter {
  readonly id = "lark"
  readonly capabilities = CAPS
  botIdentity: Identity = { platform: "lark", userId: "ou_bot", name: "Amira", isBot: true }
  private handler: InboundHandler | undefined
  private healthState: AdapterHealth = { state: "connecting", since: Date.now() }
  posts: { thread: ThreadRef; content: Content }[] = []
  failWith: Error | undefined
  starts = 0
  signal: AbortSignal | undefined

  async start(onInbound: InboundHandler, signal: AbortSignal): Promise<void> {
    this.starts++
    this.signal = signal
    if (this.failWith) {
      this.healthState = { state: "auth_failed", since: Date.now(), detail: this.failWith.message }
      throw this.failWith
    }
    this.handler = onInbound
    this.healthState = { state: "connected", since: Date.now() }
    signal.addEventListener("abort", () => {
      this.healthState = { state: "stopped", since: Date.now() }
    })
  }
  health(): AdapterHealth {
    return this.healthState
  }
  async post(thread: ThreadRef, content: Content): Promise<MessageRef> {
    this.posts.push({ thread, content })
    return { thread, id: `om_${this.posts.length}` }
  }
  inject(event: Inbound) {
    return this.handler?.(event)
  }
}

export function dm(text: string, userId = "ou_alice", name = "Alice"): InboundMessage {
  return {
    kind: "message",
    thread: `lark:${APP_ID}:oc_dm1:dm`,
    chat: `lark:${APP_ID}:oc_dm1`,
    chatType: "dm",
    at: Date.now(),
    msg: { thread: `lark:${APP_ID}:oc_dm1:dm`, id: `om_${Math.random()}` },
    from: { platform: "lark", userId, name },
    text,
    mentionsBot: false,
    isThreadRoot: false,
  }
}

/** A stub connector: answers claim codes, records calls, exposes one thread. */
export class StubConnector implements HubConnector {
  closed = false
  configs: ConnectorConfig[] = []
  calls: string[] = []
  replies: string[] = []
  threadList: HubThreadInfo[] = [
    {
      thread: `lark:${APP_ID}:oc_g1:om_root`,
      chat: `lark:${APP_ID}:oc_g1`,
      chatName: "Project",
      chatType: "group",
      title: "Clean the build",
      state: "working",
      cwd: "/tmp",
      lastActiveAt: 1,
    },
  ]
  constructor(readonly deps: HubConnectorDeps) {}
  onInbound: InboundHandler = (event) => {
    if (
      event.kind === "message" &&
      event.chatType === "dm" &&
      this.deps.claims.tryClaim(event.text, event.from, event.thread)
    )
      this.replies.push("claimed")
    return undefined
  }
  updateConfig(config: ConnectorConfig) {
    this.configs.push(config)
  }
  status() {
    return { sessions: { active: 1, busy: 1, queued: 0 }, pendingApprovals: 2 }
  }
  threads() {
    return this.threadList
  }
  stopThread(thread: ThreadRef) {
    this.calls.push(`stop ${thread}`)
    return this.threadList.some((t) => t.thread === thread)
  }
  releaseThread(thread: ThreadRef) {
    this.calls.push(`release ${thread}`)
    return true
  }
  resetThread(thread: ThreadRef) {
    this.calls.push(`reset ${thread}`)
    return true
  }
  /** Set to hold thread.send until resolved (the hub's "queued" answer). */
  sendGate?: Promise<void>
  async sendThread(thread: ThreadRef, text: string) {
    this.calls.push(`send ${thread} ${text}`)
    await this.sendGate
    return this.threadList.some((t) => t.thread === thread)
  }
  tail(thread: ThreadRef, limit: number) {
    return thread === this.threadList[0]!.thread
      ? Array.from({ length: 5 }, (_, i) => ({ at: i, kind: "assistant" as const, text: `line ${i}` })).slice(
          -limit,
        )
      : undefined
  }
  async close() {
    this.closed = true
  }
}

export class StubBackend implements HubSessionBackend {
  closed = false
  async close() {
    this.closed = true
  }
}

export function hubOptions(home: string, over: Partial<HubOptions> = {}) {
  const adapter = new StubAdapter()
  const backend = new StubBackend()
  const connectors: StubConnector[] = []
  const options: HubOptions = {
    home,
    version: "0.1.0-test",
    identity: `test:${process.pid}`,
    probe: async (pid) =>
      pid === process.pid ? { kind: "alive", identity: `test:${process.pid}` } : { kind: "dead" },
    createAdapter: () => adapter,
    createBackend: () => backend,
    createConnector: (deps) => {
      const c = new StubConnector(deps)
      connectors.push(c)
      return c
    },
    testConnection: async () => ({ ok: true, bot: { name: "Amira", openId: "ou_bot" } }),
    env: {},
    ...over,
  }
  return { options, adapter, backend, connectors }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

export interface CaughtError {
  code?: string
  exitCode?: number
  message: string
}
/** The rejection of `promise` (fails the test when it resolves). */
export function caught(promise: Promise<unknown>): Promise<CaughtError> {
  return promise.then(
    () => {
      throw new Error("expected a rejection")
    },
    (error: unknown) => error as CaughtError,
  )
}
/** `.then(fail, (e: CaughtError) => e)` types a rejection and fails on success. */
export const fail = (): never => {
  throw new Error("expected a rejection")
}
