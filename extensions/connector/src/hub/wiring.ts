/**
 * INTEGRATION POINT (spec §19): turns the core's createConnector / RpcPool / stores and the lark
 * adapter's createLarkAdapter / checkLarkApp into the hub's injected factories.
 *
 * Every module is imported lazily (typed dynamic imports), so loading this file never pulls in
 * the Feishu SDK: `command.ts` (and through it the TUI extension) imports wiring.ts, and spec §1.1
 * forbids the TUI from loading adapters/lark/index.ts. Only `createAdapter` loads it, inside the hub.
 */
import type { Connector } from "../core/connector.ts"
import type { ThreadInfo } from "../core/router.ts"
import { isDmThread } from "../core/thread-ref.ts"
import type { PlatformAdapter, ThreadRef } from "../core/types.ts"
import type { SessionBackend } from "../sessions/backend.ts"
import type { ConfigSource } from "../store/config.ts"
import type { ConnectorConfig } from "../store/schema.ts"
import type { HubConnector, HubConnectorDeps, HubOptions, HubSessionBackend } from "./daemon.ts"
import type { HubLogger } from "./log.ts"
import type { ConnectionTestResult, HubThreadInfo } from "./results.ts"
import type { LarkCredentials } from "./store.ts"

/** The core's Logger is `info(msg, fields)`; the hub's carries a scope. */
export function scopedLogger(log: HubLogger, scope: string) {
  return {
    info: (msg: string, fields?: Record<string, unknown>) => log.info(scope, msg, fields),
    warn: (msg: string, fields?: Record<string, unknown>) => log.warn(scope, msg, fields),
    error: (msg: string, fields?: Record<string, unknown>) => log.error(scope, msg, fields),
  }
}

/** A live config the pool reads through `current()`; the hub pushes every change into it. */
export function configHolder(initial: ConnectorConfig) {
  let config = initial
  return {
    current: () => config,
    set(next: ConnectorConfig) {
      config = next
    },
  }
}

export function toThreadInfo(t: ThreadInfo): HubThreadInfo {
  return {
    thread: t.thread,
    chat: t.chat,
    ...(t.chatName ? { chatName: t.chatName } : {}),
    chatType: isDmThread(t.thread) ? "dm" : "group",
    ...(t.title ? { title: t.title } : {}),
    state: t.state,
    cwd: t.cwd,
    ...(t.sessionId ? { sessionId: t.sessionId } : {}),
    lastActiveAt: t.lastActiveAt,
    ...(t.muted ? { muted: true } : {}),
  }
}

/**
 * Adapts the core Connector to the hub. `source` is the core's FileConfigSource: the hub writes
 * config.json itself (config.patch, pairing, bot identity) and then has the core re-read it.
 */
export function adaptConnector(
  c: Connector,
  holder: ReturnType<typeof configHolder>,
  source?: Pick<ConfigSource, "current"> & { reload?(): unknown },
): HubConnector {
  const known = (thread: ThreadRef) => c.threads().some((t) => t.thread === thread)
  const op = (name: "stop" | "release" | "reset") => async (thread: ThreadRef) => {
    if (!known(thread)) return false
    await c.router[name](thread)
    return true
  }
  return {
    onInbound: (event) => c.onInbound(event),
    updateConfig: (config) => {
      holder.set(config)
      try {
        source?.reload?.()
      } catch {}
    },
    status: () => {
      const s = c.status()
      return { sessions: s.sessions, pendingApprovals: s.pendingApprovals, collect: s.collect }
    },
    threads: () => c.threads().map(toThreadInfo),
    stopThread: op("stop"),
    releaseThread: op("release"),
    resetThread: op("reset"),
    muteThread: (t, muted) => c.mute(t, muted),
    tail: (t, limit) => (known(t) ? c.tail(t, limit) : undefined),
    sendThread: async (t, text) => {
      if (!known(t)) return false
      await c.router.send(t, text)
      return true
    },
    createClaim: () => c.gate.createClaim(),
    restoreClaim: (hash, expiresAt) => c.gate.restoreClaim(hash, expiresAt),
    close: () => c.close(),
  }
}

/**
 * The pool as the core connector sees it: everything but close(). The hub creates the pool once
 * and closes it in its own teardown; the connector is rebuilt on every reconnect, and closing it
 * must not close the pool the next connector shares.
 */
export function borrowedBackend(backend: SessionBackend): SessionBackend {
  return {
    acquire: (thread, opts) => backend.acquire(thread, opts),
    release: (thread) => backend.release(thread),
    active: () => backend.active(),
    queued: () => backend.queued(),
    get max() {
      return backend.max
    },
    close: async () => {},
  }
}

export interface WiringContext {
  amiraArgv: string[]
  env?: Record<string, string | undefined>
  /** Extra RpcPool options (tests: env for a fake child, reapIntervalMs, startupTimeoutMs). */
  pool?: { env?: Record<string, string | undefined>; reapIntervalMs?: number; startupTimeoutMs?: number }
}

export function defaultHubFactories(
  ctx: WiringContext,
): Pick<HubOptions, "createAdapter" | "createBackend" | "createConnector" | "testConnection"> {
  let holder: ReturnType<typeof configHolder> | undefined
  return {
    async createAdapter({ credentials, log }): Promise<PlatformAdapter> {
      const { createLarkAdapter } = await import("../adapters/lark/index.ts")
      return createLarkAdapter({
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        brand: credentials.brand,
        log: (level, msg, fields) => log.log(level, "lark", msg, fields),
      })
    },
    async createBackend({ config, log }): Promise<HubSessionBackend> {
      holder ??= configHolder(config)
      const h = holder
      const { RpcPool } = await import("../sessions/rpc-pool.ts")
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
        import("../core/connector.ts"),
        import("../store/config.ts"),
        import("../store/threads.ts"),
        import("../store/chat-log.ts"),
        import("../store/paths.ts"),
      ])
      const source = new FileConfigSource(deps.home, deps.config)
      const connector = createConnector({
        adapter: deps.adapter,
        // createBackend above made it: the hub only knows it as something it can close, and
        // closes it itself (Hub.teardown), so a reconnect's connector.close() leaves it open.
        backend: borrowedBackend(deps.backend as SessionBackend),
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
      const { checkLarkApp } = await import("../adapters/lark/auth.ts")
      const check = await checkLarkApp(credentials, { signal })
      return check.ok
        ? { ok: true, bot: { name: check.bot.name, openId: check.bot.openId } }
        : { ok: false, message: check.message, consoleUrl: check.consoleUrl }
    },
  }
}
