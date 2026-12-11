/**
 * INTEGRATION POINT (spec §19): turns builder A's createConnector / RpcPool and builder B's
 * createLarkAdapter / checkLarkApp into the hub's injected factories. The modules are loaded at
 * run time by computed specifier, so the hub typechecks and tests without them; the adaptation
 * below follows the spec's names (§5.2, §12, §19) and is tolerant of small shape differences.
 * Finalize against A's and B's merged code (see the builder C report).
 */
import type { PlatformAdapter, ThreadRef } from "../core/types.ts"
import type { ConnectorConfig } from "../store/schema.ts"
import type { HubConnector, HubConnectorDeps, HubOptions, HubSessionBackend } from "./daemon.ts"
import type { HubLogger } from "./log.ts"
import type { ConnectionTestResult, HubTailEntry, HubThreadInfo, ThreadState } from "./results.ts"
import type { LarkCredentials } from "./store.ts"

const LARK_ADAPTER = "../adapters/lark/index.ts"
const LARK_AUTH = "../adapters/lark/auth.ts"
const RPC_POOL = "../sessions/rpc-pool.ts"
const CONNECTOR = "../core/connector.ts"
const STORE_CONFIG = "../store/config.ts"
const STORE_THREADS = "../store/threads.ts"
const STORE_CHAT_LOG = "../store/chat-log.ts"
const STORE_PATHS = "../store/paths.ts"

// biome-ignore lint/suspicious/noExplicitAny: modules of other builders, adapted structurally.
type Any = any
const load = (spec: string): Promise<Any> => import(/* @vite-ignore */ new URL(spec, import.meta.url).href)

/** A's Logger is `info(msg, fields)`; the hub's carries a scope. */
export function scopedLogger(log: HubLogger, scope: string) {
  return {
    info: (msg: string, fields?: Record<string, unknown>) => log.info(scope, msg, fields),
    warn: (msg: string, fields?: Record<string, unknown>) => log.warn(scope, msg, fields),
    error: (msg: string, fields?: Record<string, unknown>) => log.error(scope, msg, fields),
  }
}

/** A live config other modules read through `current()` (A's ConfigSource shape). */
export function configHolder(initial: ConnectorConfig) {
  let config = initial
  const listeners = new Set<(c: ConnectorConfig) => void>()
  return {
    current: () => config,
    set(next: ConnectorConfig) {
      config = next
      for (const fn of listeners) fn(next)
    },
    onChange(fn: (c: ConnectorConfig) => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
}

function threadState(t: Any): ThreadState {
  if (t.state === "working" || t.state === "idle" || t.state === "blocked" || t.state === "released")
    return t.state
  if (t.blocked || t.pendingApproval) return "blocked"
  if (t.busy) return "working"
  return t.active === false || t.pid === undefined ? "released" : "idle"
}

/** Maps whatever A's router.list() returns onto HubThreadInfo. */
export function toThreadInfo(t: Any): HubThreadInfo {
  return {
    thread: String(t.thread),
    chat: String(t.chat ?? String(t.thread).split(":").slice(0, 3).join(":")),
    ...(t.chatName ? { chatName: String(t.chatName) } : {}),
    ...(t.chatType ? { chatType: t.chatType } : {}),
    ...(t.title ? { title: String(t.title) } : {}),
    state: threadState(t),
    cwd: String(t.cwd ?? ""),
    ...(t.sessionId ? { sessionId: String(t.sessionId) } : {}),
    lastActiveAt: Number(t.lastActiveAt ?? t.lastTurnAt ?? t.createdAt ?? 0),
    ...(t.muted ? { muted: true } : {}),
  }
}

/**
 * Adapts A's Connector (core/connector.ts): {onInbound, router, gate, status(), threads(),
 * tail(), mute(), close()}. `source` is A's FileConfigSource, reloaded when the hub changes the file.
 */
export function adaptConnector(c: Any, holder: ReturnType<typeof configHolder>, source?: Any): HubConnector {
  const router = c.router ?? {}
  const gate = c.gate
  const known = (thread: ThreadRef) =>
    typeof c.threads !== "function" || c.threads().some((t: Any) => t.thread === thread)
  const op = (name: "stop" | "release" | "reset") =>
    typeof router[name] === "function"
      ? async (thread: ThreadRef) => {
          if (!known(thread)) return false
          await router[name](thread)
          return true
        }
      : undefined
  return {
    onInbound: (event) => c.onInbound(event),
    updateConfig: (config) => {
      holder.set(config)
      try {
        source?.reload?.()
      } catch {}
    },
    status: () => {
      const s = c.status?.() ?? {}
      return {
        ...(s.sessions ? { sessions: s.sessions } : {}),
        ...(typeof s.pendingApprovals === "number" ? { pendingApprovals: s.pendingApprovals } : {}),
        ...(s.collect ? { collect: s.collect } : {}),
      }
    },
    threads: typeof c.threads === "function" ? () => c.threads().map(toThreadInfo) : undefined,
    stopThread: op("stop"),
    releaseThread: op("release"),
    resetThread: op("reset"),
    muteThread: typeof c.mute === "function" ? (t, muted) => c.mute(t, muted) : undefined,
    tail:
      typeof c.tail === "function"
        ? (t, limit) => (known(t) ? (c.tail(t, limit) as HubTailEntry[]) : undefined)
        : undefined,
    createClaim: gate?.createClaim ? () => gate.createClaim() : undefined,
    restoreClaim: gate?.restoreClaim ? (hash, expiresAt) => gate.restoreClaim(hash, expiresAt) : undefined,
    close: async () => {
      await c.close?.()
    },
  }
}

export interface WiringContext {
  amiraArgv: string[]
  env?: Record<string, string | undefined>
  /** Extra RpcPool options (tests: env for a fake child, reapIntervalMs). */
  pool?: Record<string, unknown>
}

export function defaultHubFactories(
  ctx: WiringContext,
): Pick<HubOptions, "createAdapter" | "createBackend" | "createConnector" | "testConnection"> {
  let holder: ReturnType<typeof configHolder> | undefined
  return {
    async createAdapter({ credentials, log }): Promise<PlatformAdapter> {
      const mod = await load(LARK_ADAPTER)
      // B's LarkLog is (level, msg, fields).
      return mod.createLarkAdapter({
        ...credentials,
        log: (level: "debug" | "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) =>
          log.log(level, "lark", msg, fields),
      })
    },
    async createBackend({ config, log }): Promise<HubSessionBackend> {
      holder ??= configHolder(config)
      const h = holder
      const { RpcPool } = await load(RPC_POOL)
      return new RpcPool({
        amiraArgv: ctx.amiraArgv,
        maxChildren: () => h.current().sessions.maxChildren,
        idleMinutes: () => h.current().sessions.idleMinutes,
        model: () => h.current().sessions.model,
        log: scopedLogger(log, "sessions"),
        ...ctx.pool,
      })
    },
    async createConnector(deps: HubConnectorDeps): Promise<HubConnector> {
      holder ??= configHolder(deps.config)
      holder.set(deps.config)
      const [
        { createConnector },
        { FileConfigSource },
        { ThreadStore },
        { FileChatLog },
        { connectorPaths },
      ] = await Promise.all([
        load(CONNECTOR),
        load(STORE_CONFIG),
        load(STORE_THREADS),
        load(STORE_CHAT_LOG),
        load(STORE_PATHS),
      ])
      const source = new FileConfigSource(deps.home, deps.config)
      const connector = createConnector({
        adapter: deps.adapter,
        backend: deps.backend,
        config: source,
        store: {
          threads: new ThreadStore(connectorPaths(deps.home).threads),
          chatLog: new FileChatLog(deps.home),
        },
        log: scopedLogger(deps.log, "core"),
        startedAt: deps.startedAt,
        secrets: deps.secrets,
        onEvent: deps.emit,
      })
      return adaptConnector(connector, holder, source)
    },
    async testConnection(credentials: LarkCredentials, signal: AbortSignal): Promise<ConnectionTestResult> {
      const { checkLarkApp } = await load(LARK_AUTH)
      const check = await checkLarkApp(credentials, { signal })
      return check.ok
        ? { ok: true, bot: { name: check.bot.name, openId: check.bot.openId } }
        : { ok: false, message: check.message, consoleUrl: check.consoleUrl }
    },
  }
}
