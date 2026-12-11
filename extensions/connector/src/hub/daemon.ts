/**
 * The hub process (spec §11.3): holds the single bot connection, runs the core connector, and
 * serves the IPC protocol to the TUI and the CLI. Everything platform- or session-specific is
 * injected (createAdapter / createBackend / createConnector), so tests run it with fakes.
 */
import { createHash, randomInt } from "node:crypto"
import { type FSWatcher, watch } from "node:fs"
import type { Identity, InboundHandler, PlatformAdapter, ThreadRef } from "../core/types.ts"
import type { ConnectorConfig } from "../store/schema.ts"
import { EventRing, type HubEventDraft } from "./events.ts"
import { acquireLock, type IdentityProbe } from "./lock.ts"
import { HubLog, type HubLogger } from "./log.ts"
import type { HubRequest, HubStatus, HubWatchResult } from "./protocol.ts"
import type {
  ClaimResult,
  ConnectionTestResult,
  HubTailEntry,
  HubThreadInfo,
  PendingPair,
  ProbeResult,
} from "./results.ts"
import {
  endpointFor,
  errorMessage,
  HubError,
  type HubFileStatus,
  type HubInfo,
  isDirectory,
  type LarkCredentials,
  mergePatch,
  newToken,
  paths,
  readConfig,
  readHubInfo,
  readThreadsFile,
  resolveLarkCredentials,
  writeConfig,
  writeHubInfo,
} from "./store.ts"
import { type HubServer, listenHub } from "./transport.ts"

/** What the hub needs from a session backend: only shutdown. The connector does the rest. */
export interface HubSessionBackend {
  close(): Promise<void>
}

/** Owner claim hook handed to the core: a DM equal to the live claim code makes the sender owner. */
export interface ClaimHook {
  tryClaim(text: string, user: Identity, thread?: ThreadRef): boolean
}

export interface HubConnectorDeps {
  adapter: PlatformAdapter
  backend: HubSessionBackend
  config: ConnectorConfig
  home: string
  log: HubLogger
  now: () => number
  /** Hub start time, for the gate's stale-message rule. */
  startedAt: number
  /** Events for TUI watchers: thread state, pair requests, approvals. */
  emit(event: HubEventDraft): void
  claims: ClaimHook
  /** Exact secret values the core must mask in everything it sends (the App Secret). */
  secrets: () => readonly string[]
}

/** The hub's view of the core connector (A's createConnector, adapted in wiring.ts). */
export interface HubConnector {
  onInbound: InboundHandler
  updateConfig?(config: ConnectorConfig): void
  status?(): {
    sessions?: Partial<HubStatus["sessions"]>
    pendingApprovals?: number
    collect?: HubStatus["platforms"][number]["collect"]
  }
  threads?(): HubThreadInfo[]
  stopThread?(thread: ThreadRef): Promise<boolean | undefined> | boolean | undefined
  releaseThread?(thread: ThreadRef): Promise<boolean | undefined> | boolean | undefined
  resetThread?(thread: ThreadRef): Promise<boolean | undefined> | boolean | undefined
  muteThread?(thread: ThreadRef, muted: boolean): Promise<boolean | undefined> | boolean | undefined
  tail?(thread: ThreadRef, limit: number): HubTailEntry[] | undefined
  /** Local text for the thread's session (thread.send); false for an unknown thread. */
  sendThread?(thread: ThreadRef, text: string): Promise<boolean | undefined> | boolean | undefined
  /** Owner claim owned by the core gate (preferred over the hub fallback). */
  createClaim?(): { code: string; expiresAt: number; hash?: string }
  restoreClaim?(hash: string, expiresAt: number): void
  close(): Promise<void>
}

export interface HubOptions {
  home: string
  version: string
  /** Process birth identity of this process, written into hub.lock and hub.json. */
  identity: string | null
  probe: IdentityProbe
  createAdapter(input: {
    platform: "lark"
    credentials: LarkCredentials
    config: ConnectorConfig
    log: HubLogger
  }): PlatformAdapter | Promise<PlatformAdapter>
  createBackend(input: {
    config: ConnectorConfig
    home: string
    log: HubLogger
  }): HubSessionBackend | Promise<HubSessionBackend>
  createConnector(deps: HubConnectorDeps): HubConnector | Promise<HubConnector>
  testConnection?(credentials: LarkCredentials, signal: AbortSignal): Promise<ConnectionTestResult>
  /** Secures the connector directory (Windows ACL); default does nothing. */
  secure?(): Promise<void>
  env?: Record<string, string | undefined>
  now?: () => number
  /** Retry interval after a failed connect; default 5 min (auth) / 30 s (other). */
  authRetryMs?: number
  retryMs?: number
  echo?: (line: string) => void
  debug?: boolean
  pid?: number
  /** How long thread.send waits for the session before answering "queued"; default 8 s. */
  sendWaitMs?: number
}

const PAIR_TTL_MS = 60 * 60_000
/** thread.send's limit; a chat message is cut far shorter. */
export const MAX_LOCAL_MESSAGE_CHARS = 20_000
/** How long thread.send waits for the session before answering "queued" (under the client's 15 s). */
const SEND_WAIT_MS = 8000
const CLAIM_TTL_MS = 60 * 60_000
const CLAIM_MAX_ATTEMPTS = 10
const COLLECT_UNKNOWN_MS = 10 * 60_000

const sha = (text: string) => createHash("sha256").update(text).digest("hex")
const userKeyOf = (identity: Identity) => `${identity.platform}:${identity.userId}`

/**
 * Fallback owner claim codes, used only when the core gate does not offer claims. Same shape as
 * the gate's (spec §4.3): six digits and two check digits, e.g. "482193-07".
 */
function claimCheck(digits: string): string {
  let sum = 0
  for (let i = 0; i < digits.length; i++) sum += Number(digits[i]) * (i + 3)
  return String(sum % 97).padStart(2, "0")
}
export function makeClaimCode(digits = String(randomInt(0, 1_000_000)).padStart(6, "0")): string {
  return `${digits}-${claimCheck(digits)}`
}
export function normalizeClaimCode(text: string): string | undefined {
  const match = /^\s*(\d{6})[\s-]?(\d{2})\s*$/.exec(text)
  if (!match || claimCheck(match[1]!) !== match[2]) return undefined
  return `${match[1]}-${match[2]}`
}

/** Chat sessions run in these directories: a changed cwd must exist (validateConfig only checks shape). */
export function checkDirectories(next: ConnectorConfig, previous?: ConnectorConfig): void {
  const dirs: [string, string | undefined, string | undefined][] = [
    ["defaults.cwd", next.defaults?.cwd, previous?.defaults?.cwd],
    ...Object.entries(next.chats ?? {}).map(
      ([key, chat]) =>
        [`chats.${key}.cwd`, chat.cwd, previous?.chats?.[key]?.cwd] as [
          string,
          string | undefined,
          string | undefined,
        ],
    ),
  ]
  for (const [where, dir, before] of dirs)
    if (dir && dir !== before && !isDirectory(dir))
      throw new HubError(`${where}: not an existing absolute directory: ${dir}`, 2, "invalid")
}

export class Hub {
  readonly done: Promise<number>
  private resolveDone!: (code: number) => void
  private readonly now: () => number
  private readonly ring: EventRing
  readonly log: HubLogger
  private config!: ConnectorConfig
  private token = newToken()
  private state: HubStatus["state"] = "starting"
  private fileStatus: HubFileStatus = "starting"
  private lastError: string | undefined
  private startedAt = 0
  private releaseLock: (() => void) | undefined
  private server: HubServer | undefined
  private backend: HubSessionBackend | undefined
  private adapter: PlatformAdapter | undefined
  private connector: HubConnector | undefined
  private adapterAbort: AbortController | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private watcher: FSWatcher | undefined
  private reloadTimer: ReturnType<typeof setTimeout> | undefined
  private stopping: Promise<void> | undefined
  private claim: { hash: string; expiresAt: number; attempts: number } | undefined
  private claimInfo: { hash: string; expiresAt: number } | undefined
  private collectSeenAll = false
  private credentials: LarkCredentials | undefined

  constructor(private readonly options: HubOptions) {
    this.now = options.now ?? Date.now
    this.ring = new EventRing(undefined, this.now)
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve
    })
    this.log = new HubLog({
      file: paths(options.home).log,
      debug: options.debug ?? options.env?.AMIRA_CONNECTOR_DEBUG === "1",
      secrets: () => [this.token, this.credentials?.appSecret ?? ""],
      echo: options.echo,
      now: this.now,
      onEntry: (level, text) => {
        if (level !== "debug") this.ring.push({ type: "log", level, text })
      },
    })
  }

  get pid(): number {
    return this.options.pid ?? process.pid
  }

  /** Takes the lock, opens IPC and connects. Resolves once running or auth_failed. */
  async start(): Promise<void> {
    const { home } = this.options
    this.startedAt = this.now()
    const lock = await acquireLock(
      home,
      { pid: this.pid, identity: this.options.identity, startedAt: this.startedAt },
      this.options.probe,
      this.now,
    )
    if (!lock.ok)
      throw new HubError(
        `A connector hub is already running${lock.holder ? ` (PID ${lock.holder.pid})` : ""}`,
        3,
        "running",
      )
    this.releaseLock = lock.release
    try {
      await this.options.secure?.()
      const config = readConfig(home)
      if (!config)
        throw new HubError("Connector is not set up; run amira connector setup", 4, "not_configured")
      this.config = config
      const credentials = resolveLarkCredentials(home, this.options.env ?? process.env, config)
      if (!config.platforms.lark?.enabled || !credentials)
        throw new HubError("No Feishu/Lark app is configured; run amira connector setup", 4, "not_configured")
      this.credentials = credentials
      const previous = readHubInfo(home)
      if (previous?.claimHash && (previous.claimExpiresAt ?? 0) > this.now())
        this.claimInfo = { hash: previous.claimHash, expiresAt: previous.claimExpiresAt! }
      try {
        this.server = await listenHub(endpointFor(home), this.token, (request, signal) =>
          this.handle(request, signal),
        )
      } catch (error) {
        throw new HubError(
          `Cannot open the hub endpoint (another hub?): ${errorMessage(error)}`,
          3,
          "running",
        )
      }
      this.writeInfo("starting")
      this.log.info("hub", "starting", { pid: this.pid, version: this.options.version })
      this.watchConfig()
      this.backend = await this.options.createBackend({ config, home, log: this.log })
      await this.connect()
    } catch (error) {
      await this.teardown(error instanceof HubError ? undefined : errorMessage(error))
      throw error
    }
  }

  private async connect(): Promise<void> {
    if (this.stopping) return
    const { home } = this.options
    this.adapterAbort?.abort()
    await this.connector?.close().catch(() => {})
    this.connector = undefined
    try {
      const fresh = resolveLarkCredentials(home, this.options.env ?? process.env, this.config)
      if (fresh) this.credentials = fresh
      const credentials = this.credentials!
      const adapter = await this.options.createAdapter({
        platform: "lark",
        credentials,
        config: this.config,
        log: this.log,
      })
      this.adapter = adapter
      const connector = await this.options.createConnector({
        adapter,
        backend: this.backend!,
        config: this.config,
        home,
        log: this.log,
        now: this.now,
        startedAt: this.startedAt,
        emit: (event) => this.emit(event),
        claims: { tryClaim: (text, user, thread) => this.tryClaim(text, user, thread) },
        secrets: () => (this.credentials?.appSecret ? [this.credentials.appSecret] : []),
      })
      this.connector = connector
      if (this.claimInfo && this.claimInfo.expiresAt > this.now()) {
        if (connector.restoreClaim) connector.restoreClaim(this.claimInfo.hash, this.claimInfo.expiresAt)
        else this.claim = { ...this.claimInfo, attempts: 0 }
      }
      const controller = new AbortController()
      this.adapterAbort = controller
      const onInbound: InboundHandler = (event) => {
        if (event.kind === "message" && event.chatType === "group" && !event.mentionsBot)
          this.collectSeenAll = true
        return connector.onInbound(event)
      }
      await adapter.start(onInbound, controller.signal)
      if (this.stopping) return
      this.lastError = undefined
      this.setState("running")
      this.log.info("hub", "connected", { platform: adapter.id })
      this.recordBot(adapter.botIdentity)
    } catch (error) {
      if (this.stopping) return
      const kind = (error as { kind?: string }).kind
      const auth = kind === "auth" || this.adapter?.health().state === "auth_failed"
      this.lastError = errorMessage(error)
      this.log.error("hub", auth ? "authentication failed" : "connect failed", { error: this.lastError })
      this.setState(auth ? "auth_failed" : "starting")
      const delay = auth ? (this.options.authRetryMs ?? 5 * 60_000) : (this.options.retryMs ?? 30_000)
      clearTimeout(this.retryTimer)
      this.retryTimer = setTimeout(() => void this.connect(), delay)
      this.retryTimer.unref?.()
    }
  }

  private recordBot(bot: Identity | undefined): void {
    const lark = this.config.platforms.lark
    if (!bot || !lark) return
    if (lark.botOpenId === bot.userId && (bot.name === undefined || lark.botName === bot.name)) return
    try {
      this.mutateConfig((c) => {
        if (c.platforms.lark) {
          c.platforms.lark.botOpenId = bot.userId
          if (bot.name) c.platforms.lark.botName = bot.name
        }
      })
    } catch (error) {
      this.log.warn("config", "cannot record the bot identity", { error: errorMessage(error) })
    }
  }

  private setState(state: HubStatus["state"]): void {
    this.state = state
    this.writeInfo(state)
    this.ring.push({ type: "status", status: this.status() })
  }

  private writeInfo(status: HubFileStatus): void {
    this.fileStatus = status
    const info: HubInfo = {
      pid: this.pid,
      identity: this.options.identity,
      endpoint: endpointFor(this.options.home),
      token: this.token,
      version: this.options.version,
      status,
      startedAt: this.startedAt,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.claimInfo && this.claimInfo.expiresAt > this.now()
        ? { claimHash: this.claimInfo.hash, claimExpiresAt: this.claimInfo.expiresAt }
        : {}),
    }
    try {
      writeHubInfo(this.options.home, info)
    } catch (error) {
      this.log.error("hub", "cannot write hub.json", { error: errorMessage(error) })
    }
  }

  private watchConfig(): void {
    try {
      this.watcher = watch(paths(this.options.home).dir, (_type, name) => {
        if (name && String(name) !== "config.json") return
        clearTimeout(this.reloadTimer)
        this.reloadTimer = setTimeout(() => this.reloadConfig(), 300)
      })
      this.watcher.on("error", () => {})
      this.watcher.unref?.()
    } catch (error) {
      this.log.warn("config", "cannot watch config.json; restart the hub after editing it", {
        error: errorMessage(error),
      })
    }
  }

  /** Re-reads config.json; a broken file keeps the old config and records lastError. */
  reloadConfig(): void {
    try {
      const next = readConfig(this.options.home)
      if (!next || next.rev === this.config.rev) return
      this.applyConfig(next)
      this.log.info("config", "reloaded", { rev: next.rev })
    } catch (error) {
      this.lastError = errorMessage(error)
      this.log.error("config", "reload failed; keeping the previous config", { error: this.lastError })
      this.writeInfo(this.fileStatus)
    }
  }

  private applyConfig(config: ConnectorConfig): void {
    this.config = config
    this.connector?.updateConfig?.(config)
  }

  /** Read-modify-write against the file on disk, so writes by the core are never lost. */
  private mutateConfig(fn: (config: ConnectorConfig) => void): ConnectorConfig {
    const current = readConfig(this.options.home) ?? this.config
    const draft = structuredClone(current)
    fn(draft)
    const written = writeConfig(this.options.home, draft)
    this.applyConfig(written)
    return written
  }

  // ---------- claim ----------

  createClaim(): ClaimResult {
    // The core gate owns claims when it offers them; the hub keeps only the hash for hub.json.
    const delegated = this.connector?.createClaim?.()
    if (delegated) {
      this.claim = undefined
      this.claimInfo = { hash: delegated.hash ?? sha(delegated.code), expiresAt: delegated.expiresAt }
      this.writeInfo(this.fileStatus)
      this.log.info("access", "owner claim code created")
      return { code: delegated.code, expiresAt: delegated.expiresAt }
    }
    const code = makeClaimCode()
    const expiresAt = this.now() + CLAIM_TTL_MS
    this.claim = { hash: sha(code), expiresAt, attempts: 0 }
    this.claimInfo = { hash: this.claim.hash, expiresAt }
    this.writeInfo(this.fileStatus)
    this.log.info("access", "owner claim code created")
    return { code, expiresAt }
  }

  tryClaim(text: string, user: Identity, thread?: ThreadRef): boolean {
    const claim = this.claim
    if (!claim) return false
    const code = normalizeClaimCode(text)
    if (!code) return false
    if (this.now() > claim.expiresAt || sha(code) !== claim.hash) {
      claim.attempts++
      if (this.now() > claim.expiresAt || claim.attempts >= CLAIM_MAX_ATTEMPTS) {
        this.claim = undefined
        this.claimInfo = undefined
        this.writeInfo(this.fileStatus)
        this.log.warn("access", "owner claim code invalidated (expired or too many attempts)")
      }
      return false
    }
    this.claim = undefined
    this.claimInfo = undefined
    const key = userKeyOf(user)
    this.mutateConfig((c) => {
      c.owner = key
      if (!c.allowFrom.includes(key)) c.allowFrom.push(key)
      if (!c.approvers.includes(key)) c.approvers.push(key)
      if (thread?.endsWith(":dm")) c.homeChannel = thread
    })
    this.writeInfo(this.fileStatus)
    this.ring.push({ type: "claimed", owner: key, ...(user.name ? { name: user.name } : {}) })
    this.log.info("access", "owner claimed", { owner: key })
    return true
  }

  // ---------- status ----------

  private pendingPairs(): PendingPair[] {
    const cutoff = this.now() - PAIR_TTL_MS
    return this.config.pending.filter((p) => p.at >= cutoff)
  }

  status(): HubStatus {
    const connectorStatus = this.connector?.status?.() ?? {}
    const lark = this.config?.platforms.lark
    const health = this.adapter?.health() ?? {
      state:
        this.state === "auth_failed" ? "auth_failed" : this.state === "stopping" ? "stopped" : "connecting",
      since: this.startedAt,
    }
    const collect: HubStatus["platforms"][number]["collect"] = connectorStatus.collect
      ? connectorStatus.collect
      : !lark?.collectGroupMessages
        ? "mentions"
        : this.collectSeenAll
          ? "all"
          : "unknown"
    const bot = this.adapter && this.state === "running" ? this.adapter.botIdentity : undefined
    return {
      version: this.options.version,
      pid: this.pid,
      startedAt: this.startedAt,
      state: this.state,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      platforms: lark
        ? [
            {
              id: "lark",
              health,
              bot: {
                ...((bot?.name ?? lark.botName) ? { name: bot?.name ?? lark.botName } : {}),
                ...((bot?.userId ?? lark.botOpenId) ? { openId: bot?.userId ?? lark.botOpenId } : {}),
              },
              collect,
            },
          ]
        : [],
      sessions: {
        active: 0,
        busy: 0,
        queued: 0,
        max: this.config?.sessions.maxChildren ?? 4,
        ...connectorStatus.sessions,
      },
      pendingApprovals: connectorStatus.pendingApprovals ?? 0,
      pendingPairs: this.config ? this.pendingPairs().length : 0,
    }
  }

  /** collect stays "unknown" for the first 10 minutes; exposed for tests. */
  get collectWindowOpen(): boolean {
    return this.now() - this.startedAt < COLLECT_UNKNOWN_MS
  }

  // ---------- IPC ----------

  async handle(request: HubRequest, signal: AbortSignal): Promise<unknown> {
    switch (request.op) {
      case "probe":
        return {
          ready: this.state === "running" || this.state === "auth_failed",
          pid: this.pid,
          version: this.options.version,
          state: this.state,
        } satisfies ProbeResult
      case "status":
        return this.status()
      case "config.get":
        return { config: this.config }
      case "config.patch": {
        if (!Number.isSafeInteger(request.rev)) throw new HubError("rev must be an integer", 2, "invalid")
        const current = readConfig(this.options.home) ?? this.config
        if (current.rev !== request.rev)
          throw new HubError(`Config changed elsewhere (rev ${current.rev})`, 1, "conflict")
        const { version: _v, rev: _r, ...patch } = (request.patch ?? {}) as Record<string, unknown>
        const merged = mergePatch(current, patch)
        checkDirectories(merged, current)
        const written = writeConfig(this.options.home, merged)
        this.applyConfig(written)
        this.log.info("config", "patched", { rev: written.rev, keys: Object.keys(patch) })
        return { config: written }
      }
      case "threads.list":
        return { threads: this.threads() }
      case "thread.stop":
      case "thread.release":
      case "thread.reset": {
        const method = {
          "thread.stop": "stopThread",
          "thread.release": "releaseThread",
          "thread.reset": "resetThread",
        }[request.op] as "stopThread" | "releaseThread" | "resetThread"
        const fn = this.connector?.[method]
        if (!fn) throw new HubError(`${request.op} is not available yet`, 1, "not_supported")
        const result = await fn.call(this.connector, request.thread)
        if (result === false) throw new HubError("No such thread", 1, "not_found")
        this.log.info("threads", request.op, { thread: request.thread })
        return { ok: true }
      }
      case "thread.mute": {
        const fn = this.connector?.muteThread
        if (!fn) throw new HubError("thread.mute is not available yet", 1, "not_supported")
        const result = await fn.call(this.connector, request.thread, request.muted === true)
        if (result === false) throw new HubError("No such thread", 1, "not_found")
        return { ok: true }
      }
      case "thread.tail": {
        const limit = Math.max(1, Math.min(200, Math.floor(request.limit ?? 200)))
        const entries = this.connector?.tail?.(request.thread, limit)
        if (!entries) throw new HubError("No recent events for this thread", 1, "not_found")
        return { entries: entries.slice(-limit) }
      }
      case "thread.send": {
        const fn = this.connector?.sendThread
        if (!fn) throw new HubError("thread.send is not available", 1, "not_supported")
        const text = typeof request.text === "string" ? request.text.trim() : ""
        if (!text) throw new HubError("The message is empty", 2, "invalid")
        if (text.length > MAX_LOCAL_MESSAGE_CHARS)
          throw new HubError(`The message is longer than ${MAX_LOCAL_MESSAGE_CHARS} characters`, 2, "invalid")
        const info = this.threads().find((t) => t.thread === request.thread)
        if (!info) throw new HubError("No such thread", 1, "not_found")
        if (info.muted) throw new HubError("This thread is muted; unmute it (m) first", 1, "conflict")
        this.log.info("threads", "local message", { thread: request.thread, chars: text.length })
        // Usually the session takes it at once. Behind a busy pool it waits for a free slot:
        // answer early then rather than hold the caller; a later failure goes into the tail.
        let timer: ReturnType<typeof setTimeout> | undefined
        const sent = Promise.resolve(fn.call(this.connector, request.thread, text))
        const result = await Promise.race([
          sent,
          new Promise<"queued">((resolve) => {
            timer = setTimeout(() => resolve("queued"), this.options.sendWaitMs ?? SEND_WAIT_MS)
          }),
        ]).finally(() => clearTimeout(timer))
        if (result === "queued") {
          sent.catch(() => {})
          return { ok: true, queued: true }
        }
        if (result === false) throw new HubError("No such thread", 1, "not_found")
        return { ok: true }
      }
      case "pair.list":
        return { pending: this.pendingPairs() }
      case "pair.approve":
      case "pair.deny": {
        const code = String(request.code ?? "").trim()
        const entry = this.pendingPairs().find((p) => p.code === code)
        if (!entry) throw new HubError(`No pending pairing request with code ${code}`, 1, "not_found")
        const approve = request.op === "pair.approve"
        const approver = approve && request.approver === true
        this.mutateConfig((c) => {
          c.pending = c.pending.filter((p) => p.code !== code)
          if (approve && !c.allowFrom.includes(entry.user)) c.allowFrom.push(entry.user)
          if (approver && !c.approvers.includes(entry.user)) c.approvers.push(entry.user)
        })
        this.log.info("access", approve ? "pairing approved" : "pairing denied", {
          user: entry.user,
          approver,
        })
        return { user: entry.user, ...(entry.name ? { name: entry.name } : {}), approved: approve, approver }
      }
      case "claim.create":
        return this.createClaim()
      case "connection.test": {
        if (!this.options.testConnection)
          throw new HubError("connection.test is not available", 1, "not_supported")
        const credentials = resolveLarkCredentials(
          this.options.home,
          this.options.env ?? process.env,
          this.config,
        )
        if (!credentials)
          return { ok: false, message: "No credentials are configured" } satisfies ConnectionTestResult
        return this.options.testConnection(credentials, signal)
      }
      case "watch":
        return (await this.ring.wait(
          Number(request.sinceSeq),
          Number(request.timeoutMs ?? 25_000),
          signal,
        )) satisfies HubWatchResult
      case "notify":
        throw new HubError("notify arrives in Phase 3", 1, "not_supported")
      case "stop":
        setTimeout(() => void this.stop("stop request"), 20)
        return { stopping: true }
      default:
        throw new HubError("Unknown operation", 2, "invalid")
    }
  }

  threads(): HubThreadInfo[] {
    const live = this.connector?.threads?.()
    if (live) return live
    return readThreadsFile(this.options.home).map((t) => ({
      thread: t.thread,
      chat: t.chat,
      ...(t.chatName ? { chatName: t.chatName } : {}),
      ...(t.title ? { title: t.title } : {}),
      state: "released" as const,
      cwd: t.cwd,
      ...(t.sessionId ? { sessionId: t.sessionId } : {}),
      lastActiveAt: t.lastActiveAt,
      ...(t.muted ? { muted: true } : {}),
    }))
  }

  /** Emits an event for watchers (also used by wiring for thread state the core reports). */
  emit(event: HubEventDraft): void {
    // The core has just written config.json (a pairing request, a new owner). Re-read it now, so a
    // watcher that reacts to this event already sees the change in pair.list / status, instead of
    // after the file watcher's debounce.
    if (event.type === "pair.request" || event.type === "claimed") this.reloadConfig()
    if (event.type === "claimed" && this.claimInfo) {
      this.claimInfo = undefined
      this.writeInfo(this.fileStatus)
    }
    this.ring.push(event)
  }

  stop(reason = "stop"): Promise<void> {
    this.stopping ??= (async () => {
      this.log.info("hub", "stopping", { reason })
      this.state = "stopping"
      this.writeInfo("stopping")
      this.ring.push({ type: "status", status: this.status() })
      await this.teardown()
    })()
    return this.stopping
  }

  private async teardown(failure?: string): Promise<void> {
    clearTimeout(this.retryTimer)
    clearTimeout(this.reloadTimer)
    this.watcher?.close()
    this.adapterAbort?.abort()
    const bounded = (p: Promise<unknown> | undefined) =>
      p
        ? Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 5000).unref?.())])
        : Promise.resolve()
    await bounded(this.connector?.close())
    await bounded(this.backend?.close())
    this.ring.wakeAll()
    await this.server?.close()
    if (failure) this.lastError = failure
    if (this.server) this.writeInfo("stopped")
    this.releaseLock?.()
    this.releaseLock = undefined
    this.log.info("hub", "stopped")
    this.resolveDone(failure ? 1 : 0)
  }
}
