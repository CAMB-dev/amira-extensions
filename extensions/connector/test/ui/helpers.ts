/** Fakes for the UI tests: a scriptable control, a QR renderer with the real size rules, a UiControl. */
import type { UiControl, UiNode, UiState, ViewInput } from "@amira/api"
import type { HubStatus } from "../../src/hub/protocol.ts"
import type { HubTailEntry } from "../../src/hub/results.ts"
import { freshConfig } from "../../src/hub/store.ts"
import type { ConnectorConfig } from "../../src/store/schema.ts"
import type { ConnectorControlApi, LogEntry, Snapshot } from "../../src/ui/control.ts"
import type { QrCaps, QrRender, QrStyle } from "../../src/ui/lark-deps.ts"

/** Same fit rule as B's renderQr: half-block needs width ≥ n and height ≥ ceil(n/2) + 8. */
export function fakeRenderQr(text: string, caps: QrCaps, prefer?: QrStyle): QrRender {
  const n = 25 + 4 + Math.floor(text.length / 40) * 4
  const half = { cols: n, rows: Math.ceil(n / 2) }
  const need = { width: half.cols, height: half.rows + 8 }
  if (prefer === "link") return { style: "link", lines: [], cols: 0, rows: 0, version: 2, need }
  const fits = caps.width >= half.cols && caps.height >= half.rows + 8
  if (!caps.asciiOnly && prefer !== "ascii" && fits) {
    const glyph = caps.darkBackground !== Boolean(caps.invert) ? "█" : "▀"
    return {
      style: "halfblock",
      lines: Array.from({ length: half.rows }, () => glyph.repeat(n)),
      ...half,
      version: 2,
      need,
    }
  }
  if (caps.width >= n * 2 && caps.height >= n + 8)
    return {
      style: "ascii",
      lines: Array.from({ length: n }, () => "##".repeat(n)),
      cols: n * 2,
      rows: n,
      version: 2,
      need,
    }
  return { style: "link", lines: [], cols: 0, rows: 0, version: 2, need }
}

export function config(mutate?: (c: ConnectorConfig) => void): ConnectorConfig {
  const c = freshConfig(process.cwd())
  c.platforms.lark = {
    enabled: true,
    appId: "cli_0123456789abcdef",
    brand: "feishu",
    collectGroupMessages: true,
    botName: "Amira",
  }
  mutate?.(c)
  return c
}

export function status(over: Partial<HubStatus> = {}): HubStatus {
  return {
    version: "0.1.0",
    pid: 4242,
    startedAt: 1_000,
    state: "running",
    platforms: [
      {
        id: "lark",
        health: { state: "connected", since: 1_000, lastEventAt: 2_000 },
        bot: { name: "Amira", openId: "ou_bot" },
        collect: "all",
      },
    ],
    sessions: { active: 2, busy: 1, queued: 0, max: 4 },
    pendingApprovals: 0,
    pendingPairs: 0,
    ...over,
  }
}

export function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    at: 0,
    configured: true,
    config: config(),
    hasCredentials: true,
    running: true,
    status: status(),
    threads: [],
    pending: [],
    ...over,
  }
}

export class FakeControl implements ConnectorControlApi {
  home = "/home"
  cwd = "/work"
  calls: string[] = []
  snap: Snapshot = snapshot()
  logs: LogEntry[] = []
  configState: ConnectorConfig = config()
  async snapshot() {
    return { ...this.snap, config: this.configState }
  }
  async start() {
    this.calls.push("start")
    this.snap = snapshot()
    return status()
  }
  async stop() {
    this.calls.push("stop")
    return { wasRunning: true }
  }
  async restart() {
    this.calls.push("restart")
    return status()
  }
  async updateConfig(mutate: (c: ConnectorConfig) => void) {
    const draft = structuredClone(this.configState)
    mutate(draft)
    this.configState = { ...draft, rev: draft.rev + 1 }
    this.calls.push("updateConfig")
    return this.configState
  }
  async approvePair(code: string, approver: boolean) {
    this.calls.push(`approve ${code} ${approver}`)
    return { user: "lark:ou_bob", name: "Bob" }
  }
  async denyPair(code: string) {
    this.calls.push(`deny ${code}`)
    return { user: "lark:ou_bob" }
  }
  async createClaim() {
    this.calls.push("claim")
    return { code: "4821-68", expiresAt: Date.now() + 3600_000 }
  }
  async threadOp(op: string, thread: string) {
    this.calls.push(`${op} ${thread}`)
  }
  async mute(thread: string, muted: boolean) {
    this.calls.push(`mute ${thread} ${muted}`)
  }
  tailEntries: HubTailEntry[] = [{ at: 1, kind: "assistant", text: "done" }]
  sendError?: Error
  async tail() {
    return this.tailEntries
  }
  /** The hub answers "queued": the text reaches the tail only when the test adds it. */
  sendQueued = false
  async send(thread: string, text: string) {
    this.calls.push(`send ${thread} ${text}`)
    if (this.sendError) throw this.sendError
    if (this.sendQueued) return { queued: true }
    this.tailEntries = [...this.tailEntries, { at: 2, kind: "user", text: `Local terminal: ${text}` }]
    return { queued: false }
  }
  /** Holds tail() answers until the returned function is called. */
  holdTail(): () => void {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const entries = () => this.tailEntries
    this.tail = async () => {
      await held
      return entries()
    }
    return release
  }
  async test() {
    return { ok: true, bot: { name: "Amira" } }
  }
  watch(_since: number, signal: AbortSignal) {
    return new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("aborted"))),
    )
  }
  logTail() {
    return this.logs
  }
}

export class FakeView implements UiControl {
  closed = false
  renders = 0
  pages: { title?: string; data?: unknown }[] = []
  prompts: string[] = []
  confirms: string[] = []
  answers: { prompt?: string; confirm?: boolean } = {}
  state: Partial<UiState> = {}
  /** The claim per page depth, like the host: pushing starts unclaimed, popping restores. */
  inputs: (ViewInput | undefined)[] = [undefined]
  get input(): ViewInput | undefined {
    return this.inputs.at(-1)
  }
  setInput(input: ViewInput | undefined) {
    this.inputs[this.inputs.length - 1] = input
  }
  close() {
    this.closed = true
  }
  pushPage(page: { title?: string; data?: unknown }) {
    this.pages.push(page)
    this.inputs.push(undefined)
  }
  popPage() {
    if (this.inputs.length > 1) this.inputs.pop()
  }
  requestRender() {
    this.renders++
  }
  print() {}
  async prompt(title: string) {
    this.prompts.push(title)
    return this.answers.prompt
  }
  async confirm(question: string) {
    this.confirms.push(question)
    return this.answers.confirm ?? false
  }
  setState(patch: Partial<UiState>) {
    Object.assign(this.state, patch)
  }
  focus() {}
}

/** All strings in a node tree, for loose assertions. */
export function textOf(node: unknown): string {
  const out: string[] = []
  const walk = (v: unknown) => {
    if (typeof v === "string") out.push(v)
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) if (k !== "key" && k !== "id") walk(x)
  }
  walk(node)
  return out.join(" ")
}

export function findNode(node: UiNode | undefined, pred: (n: UiNode) => boolean): UiNode | undefined {
  if (!node) return undefined
  if (pred(node)) return node
  const kids: UiNode[] =
    node.type === "column" || node.type === "row"
      ? node.children.map((c) => c.node)
      : node.type === "box"
        ? [node.child]
        : node.type === "tabs"
          ? node.tabs.map((t) => t.body)
          : []
  for (const k of kids) {
    const hit = findNode(k, pred)
    if (hit) return hit
  }
  return undefined
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
