/**
 * The TUI's handle on the connector: reads files, talks to the hub when it runs, starts and stops
 * it. Views get it through their data, so tests and previews can pass a fake.
 */

import { existsSync, readFileSync } from "node:fs"
import type { RunCommandOptions, RunCommandResult } from "@amira/api"
import { PAIR_TTL_MS } from "../core/gate.ts"
import type { ThreadRef } from "../core/types.ts"
import { HubCallError, hubCall } from "../hub/client.ts"
import { hubRunning, updateConfigAnywhere } from "../hub/config-ops.ts"
import { type SpawnDetached, startHub, stopHub } from "../hub/launcher.ts"
import { type IdentityProbe, processIdentity } from "../hub/lock.ts"
import type { HubStatus, HubWatchResult } from "../hub/protocol.ts"
import type {
  ClaimResult,
  ConnectionTestResult,
  HubTailEntry,
  HubThreadInfo,
  PendingPair,
} from "../hub/results.ts"
import {
  errorMessage,
  type HubInfo,
  paths,
  readConfig,
  readHubInfo,
  readThreadsFile,
  resolveLarkCredentials,
} from "../hub/store.ts"
import type { ConnectorConfig } from "../store/schema.ts"

export interface Snapshot {
  at: number
  configured: boolean
  config?: ConnectorConfig
  configError?: string
  hasCredentials: boolean
  info?: Pick<HubInfo, "pid" | "status" | "startedAt" | "lastError" | "version">
  running: boolean
  status?: HubStatus
  threads: HubThreadInfo[]
  pending: PendingPair[]
}

export interface LogEntry {
  at: number
  level: "info" | "warn" | "error" | "debug"
  text: string
}

export interface ConnectorControlApi {
  readonly home: string
  readonly cwd: string
  snapshot(): Promise<Snapshot>
  start(): Promise<HubStatus>
  stop(): Promise<{ wasRunning: boolean }>
  restart(): Promise<HubStatus>
  updateConfig(mutate: (config: ConnectorConfig) => void): Promise<ConnectorConfig>
  approvePair(code: string, approver: boolean): Promise<{ user: string; name?: string }>
  denyPair(code: string): Promise<{ user: string; name?: string }>
  createClaim(): Promise<ClaimResult>
  threadOp(op: "stop" | "release" | "reset", thread: ThreadRef): Promise<void>
  mute(thread: ThreadRef, muted: boolean): Promise<void>
  tail(thread: ThreadRef): Promise<HubTailEntry[]>
  /**
   * Text for the thread's session from this terminal; not posted in the chat (hub thread.send).
   * `queued`: the session pool is full and the text waits for a free slot.
   */
  send(thread: ThreadRef, text: string): Promise<{ queued: boolean }>
  test(): Promise<ConnectionTestResult>
  watch(sinceSeq: number, signal: AbortSignal): Promise<HubWatchResult>
  logTail(lines: number): LogEntry[]
}

type Run = (argv: string[], options: RunCommandOptions) => Promise<RunCommandResult>

/** `amira` again: the compiled executable, or the runtime plus the entry script (package-command.ts). */
export function currentAmiraArgv(argv = process.argv, execPath = process.execPath): string[] {
  const script = argv[1]
  return script && /\.[cm]?[jt]s$/.test(script) && existsSync(script) ? [execPath, script] : [execPath]
}

export function parseLogLine(line: string): LogEntry | undefined {
  try {
    const e = JSON.parse(line) as { at?: number; level?: string; scope?: string; msg?: string }
    if (typeof e.at !== "number" || typeof e.msg !== "string") return undefined
    const level = e.level === "warn" || e.level === "error" || e.level === "debug" ? e.level : "info"
    return { at: e.at, level, text: `${e.scope ? `${e.scope}: ` : ""}${e.msg}` }
  } catch {
    return undefined
  }
}

export class ConnectorControl implements ConnectorControlApi {
  readonly home: string
  readonly cwd: string
  private readonly amiraArgv: string[]
  private readonly probe: IdentityProbe
  private readonly spawn?: SpawnDetached
  private readonly env: Record<string, string | undefined>
  private readonly testDirect?: () => Promise<ConnectionTestResult>

  constructor(opts: {
    home: string
    cwd: string
    run: Run
    amiraArgv?: string[]
    probe?: IdentityProbe
    spawn?: SpawnDetached
    env?: Record<string, string | undefined>
    /** Credential check when the hub is not running (B's checkLarkApp). */
    testDirect?: () => Promise<ConnectionTestResult>
  }) {
    this.home = opts.home
    this.cwd = opts.cwd
    this.amiraArgv = opts.amiraArgv ?? currentAmiraArgv()
    this.probe = opts.probe ?? ((pid) => processIdentity(pid, opts.run))
    this.spawn = opts.spawn
    this.env = opts.env ?? process.env
    this.testDirect = opts.testDirect
  }

  async snapshot(): Promise<Snapshot> {
    let config: ConnectorConfig | undefined
    let configError: string | undefined
    try {
      config = readConfig(this.home)
    } catch (error) {
      configError = errorMessage(error)
    }
    let hasCredentials = false
    try {
      hasCredentials = Boolean(resolveLarkCredentials(this.home, this.env, config))
    } catch {}
    const info = readHubInfo(this.home)
    let status: HubStatus | undefined
    let threads: HubThreadInfo[] = []
    let pending: PendingPair[] = []
    if (info && info.status !== "stopped") {
      try {
        status = await hubCall<HubStatus>(this.home, { op: "status" }, { timeoutMs: 2500 })
        threads = (await hubCall<{ threads: HubThreadInfo[] }>(this.home, { op: "threads.list" })).threads
        pending = (await hubCall<{ pending: PendingPair[] }>(this.home, { op: "pair.list" })).pending
      } catch {
        status = undefined
      }
    }
    if (!status) {
      threads = readThreadsFile(this.home).map((t) => ({
        thread: t.thread,
        chat: t.chat,
        ...(t.chatName ? { chatName: t.chatName } : {}),
        ...(t.title ? { title: t.title } : {}),
        state: "released" as const,
        cwd: t.cwd,
        lastActiveAt: t.lastActiveAt,
        ...(t.muted ? { muted: true } : {}),
      }))
      const cutoff = Date.now() - PAIR_TTL_MS
      pending = (config?.pending ?? []).filter((p) => p.at >= cutoff)
    }
    return {
      at: Date.now(),
      configured: Boolean(config?.platforms.lark?.enabled),
      ...(config ? { config } : {}),
      ...(configError ? { configError } : {}),
      hasCredentials,
      ...(info
        ? {
            info: {
              pid: info.pid,
              status: info.status,
              startedAt: info.startedAt,
              version: info.version,
              ...(info.lastError ? { lastError: info.lastError } : {}),
            },
          }
        : {}),
      running: Boolean(status),
      ...(status ? { status } : {}),
      threads,
      pending,
    }
  }

  start(): Promise<HubStatus> {
    return startHub({
      home: this.home,
      amiraArgv: this.amiraArgv,
      cwd: this.cwd,
      env: this.env,
      spawn: this.spawn,
    })
  }
  stop(): Promise<{ wasRunning: boolean }> {
    return stopHub({ home: this.home, probe: this.probe })
  }
  async restart(): Promise<HubStatus> {
    await this.stop()
    return this.start()
  }
  updateConfig(mutate: (config: ConnectorConfig) => void): Promise<ConnectorConfig> {
    return updateConfigAnywhere(this.home, mutate)
  }
  async approvePair(code: string, approver: boolean) {
    if (await hubRunning(this.home))
      return hubCall<{ user: string; name?: string }>(this.home, { op: "pair.approve", code, approver })
    const entry = this.livePair(code)
    await this.updateConfig((c) => {
      c.pending = c.pending.filter((p) => p.code !== code)
      if (!c.allowFrom.includes(entry.user)) c.allowFrom.push(entry.user)
      if (approver && !c.approvers.includes(entry.user)) c.approvers.push(entry.user)
    })
    return entry
  }
  async denyPair(code: string) {
    if (await hubRunning(this.home))
      return hubCall<{ user: string; name?: string }>(this.home, { op: "pair.deny", code })
    const entry = this.livePair(code)
    await this.updateConfig((c) => {
      c.pending = c.pending.filter((p) => p.code !== code)
    })
    return entry
  }
  /** An unexpired pairing request from config.json (the hub applies the same 1-hour limit). */
  private livePair(code: string) {
    const cutoff = Date.now() - PAIR_TTL_MS
    const entry = readConfig(this.home)?.pending.find((p) => p.code === code && p.at >= cutoff)
    if (!entry) throw new Error(`No pending pairing request with code ${code}`)
    return entry
  }
  createClaim(): Promise<ClaimResult> {
    return hubCall<ClaimResult>(this.home, { op: "claim.create" })
  }
  async threadOp(op: "stop" | "release" | "reset", thread: ThreadRef): Promise<void> {
    await hubCall(this.home, { op: `thread.${op}`, thread })
  }
  async mute(thread: ThreadRef, muted: boolean): Promise<void> {
    await hubCall(this.home, { op: "thread.mute", thread, muted })
  }
  async tail(thread: ThreadRef): Promise<HubTailEntry[]> {
    return (await hubCall<{ entries: HubTailEntry[] }>(this.home, { op: "thread.tail", thread, limit: 200 }))
      .entries
  }
  async send(thread: ThreadRef, text: string): Promise<{ queued: boolean }> {
    try {
      const result = await hubCall<{ queued?: boolean }>(this.home, { op: "thread.send", thread, text })
      return { queued: result?.queued === true }
    } catch (error) {
      // A hub started by connector 0.1.1 or earlier does not know the op.
      if (error instanceof HubCallError && error.code === "invalid" && /known operation/.test(error.message))
        throw new Error(
          "The running hub is older than this connector; restart it (Overview, r) to send from here",
        )
      throw error
    }
  }
  async test(): Promise<ConnectionTestResult> {
    try {
      return await hubCall<ConnectionTestResult>(this.home, { op: "connection.test" })
    } catch (error) {
      if (error instanceof HubCallError && error.code === "not_running" && this.testDirect)
        return this.testDirect()
      throw error
    }
  }
  watch(sinceSeq: number, signal: AbortSignal): Promise<HubWatchResult> {
    return hubCall<HubWatchResult>(this.home, { op: "watch", sinceSeq, timeoutMs: 20_000 }, { signal })
  }
  logTail(lines: number): LogEntry[] {
    const file = paths(this.home).log
    if (!existsSync(file)) return []
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .slice(-lines)
      .map(parseLogLine)
      .filter((e): e is LogEntry => Boolean(e))
  }
}
