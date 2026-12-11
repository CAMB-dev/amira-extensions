/**
 * `amira connector …` (spec §11.2, §15.1). For scripts and terminals without the TUI; the
 * interactive setup lives in the TUI (`/connector`). Every command accepts --json, and no output
 * contains the App Secret or the IPC token.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import type { PackageCommandContext } from "@amira/api"
import { HubCallError, hubCall } from "./hub/client.ts"
import { Hub } from "./hub/daemon.ts"
import { type SpawnDetached, startHub, stopHub } from "./hub/launcher.ts"
import { type IdentityProbe, processIdentity } from "./hub/lock.ts"
import type { HubRequest, HubStatus } from "./hub/protocol.ts"
import type { ClaimResult, ConnectionTestResult, HubThreadInfo, PendingPair } from "./hub/results.ts"
import {
  errorMessage,
  freshConfig,
  getPath,
  HubError,
  isDirectory,
  maskAppId,
  mergePatch,
  patchAt,
  paths,
  publicHubInfo,
  readConfig,
  readHubInfo,
  readThreadsFile,
  resolveLarkCredentials,
  secureDir,
  writeConfig,
  writeLarkCredentials,
} from "./hub/store.ts"
import { HUB_VERSION } from "./hub/version.ts"
import { defaultHubFactories } from "./hub/wiring.ts"
import type { ConnectorConfig, ResponsePolicy } from "./store/schema.ts"
import { POLICY_PRESETS } from "./store/schema.ts"
import {
  describeCheck,
  type LarkSetupDeps,
  loadLarkSetupDeps,
  type RegistrationPoll,
} from "./ui/lark-deps.ts"

export const USAGE = `Usage: amira connector <command> [options]

Use Amira from Feishu / Lark. A background hub holds the bot connection and runs one
Amira session per chat thread. Interactive setup and management: /connector in Amira.

  setup [--brand feishu|lark] [--no-qr] [--existing --app-id cli_… --app-secret-stdin]
        [--cwd DIR] [--group-policy allowlist-mention|allowlist|mention-only|respond-all|record-only]
        [--collect-group|--no-collect-group] [--exposure summary|full|link-only] [--no-start]
  serve [--detached]            Run the hub in the foreground (Ctrl+C stops it)
  start | stop | restart | status
  logs [-f] [-n N]
  config get [path]
  config set <path> <json>
  allow <userKey> [--approver]  Allowlist a user, e.g. lark:ou_xxx
  deny <userKey>                Remove a user from the allowlist and approvers
  approvers add|remove <userKey>
  pair list | approve <code> [--approver] | deny <code>
  claim                         Print a new owner claim code (DM it to the bot)
  threads | thread stop|release|reset <threadRef>
  test                          Check the credentials (tenant token + bot info)

Chat sessions use the same permission mode and rules as your terminal sessions.
Every command accepts --json; no output contains the App Secret or the hub token.

Exit codes: 0 ok, 1 error, 2 usage, 3 hub already running, 4 not set up.`

const OPTIONS = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  brand: { type: "string" },
  "no-qr": { type: "boolean" },
  existing: { type: "boolean" },
  "app-id": { type: "string" },
  "app-secret-stdin": { type: "boolean" },
  cwd: { type: "string" },
  "group-policy": { type: "string" },
  "collect-group": { type: "boolean" },
  "no-collect-group": { type: "boolean" },
  exposure: { type: "string" },
  "no-start": { type: "boolean" },
  detached: { type: "boolean" },
  follow: { type: "boolean", short: "f" },
  lines: { type: "string", short: "n" },
  approver: { type: "boolean" },
} as const

const ALLOWED: Record<string, string[]> = {
  setup: [
    "brand",
    "no-qr",
    "existing",
    "app-id",
    "app-secret-stdin",
    "cwd",
    "group-policy",
    "collect-group",
    "no-collect-group",
    "exposure",
    "no-start",
  ],
  serve: ["detached"],
  start: [],
  stop: [],
  restart: [],
  status: [],
  logs: ["follow", "lines"],
  config: [],
  allow: ["approver"],
  deny: [],
  approvers: [],
  pair: ["approver"],
  claim: [],
  threads: [],
  thread: [],
  test: [],
}

const USER_KEY = /^[a-z][a-z0-9-]*:\S+$/
const usage = (message: string) => new HubError(message, 2, "usage")

export interface CommandDeps {
  lark?: () => Promise<LarkSetupDeps>
  spawn?: SpawnDetached
  probe?: IdentityProbe
  isTTY?: boolean
  columns?: number
  env?: Record<string, string | undefined>
  /** Polling interval for start/logs -f (tests shorten it). */
  pollMs?: number
  startTimeoutMs?: number
  /** Overrides `serve` (tests). */
  serve?: (ctx: PackageCommandContext, detached: boolean) => Promise<number>
  /** Stops `logs -f` (tests). */
  signal?: AbortSignal
}

async function stdinText(ctx: PackageCommandContext, limit = 64 * 1024): Promise<string> {
  const reader = ctx.stdin.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      text += decoder.decode(next.value, { stream: true })
      if (text.length > limit) throw usage("stdin is too large")
    }
    return text + decoder.decode()
  } finally {
    reader.releaseLock()
  }
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`
  const h = Math.floor(m / 60)
  return h < 48 ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${Math.floor(h / 24)}d ${h % 24}h`
}

export function formatStatus(status: HubStatus, now = Date.now()): string {
  const lines = [
    `hub: ${status.state.replace("_", " ")} (PID ${status.pid}, up ${fmtDuration(now - status.startedAt)}, v${status.version})`,
  ]
  for (const p of status.platforms) {
    const bot = p.bot?.name ? ` · bot ${p.bot.name}` : ""
    const collect =
      p.collect === "all"
        ? "all group messages"
        : p.collect === "mentions"
          ? "@ mentions only"
          : "unknown yet"
    lines.push(
      `${p.id}: ${p.health.state.replace("_", " ")}${bot} · collect ${collect}${p.health.detail ? ` · ${p.health.detail}` : ""}`,
    )
  }
  const s = status.sessions
  lines.push(`sessions: ${s.active} active · ${s.busy} busy · ${s.queued} queued (max ${s.max})`)
  lines.push(`pending: ${status.pendingApprovals} approvals · ${status.pendingPairs} pairing requests`)
  if (status.lastError) lines.push(`last error: ${status.lastError}`)
  return `${lines.join("\n")}\n`
}

function configSummary(config: ConnectorConfig | undefined) {
  const lark = config?.platforms.lark
  return {
    configured: Boolean(lark?.enabled),
    platform: lark ? { brand: lark.brand, appId: maskAppId(lark.appId), bot: lark.botName ?? null } : null,
    cwd: config?.defaults.cwd ?? null,
    owner: config?.owner ?? null,
    allowFrom: config?.allowFrom.length ?? 0,
    approvers: config?.approvers.length ?? 0,
  }
}

/** Changes config.json through the hub when it runs (so it sees the change), directly otherwise. */
async function updateConfig(home: string, mutate: (c: ConnectorConfig) => void): Promise<ConnectorConfig> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let current: ConnectorConfig | undefined
    let viaHub = true
    try {
      current = (await hubCall<{ config: ConnectorConfig }>(home, { op: "config.get" }, { timeoutMs: 3000 }))
        .config
    } catch (error) {
      if (!(error instanceof HubCallError)) throw error
      viaHub = false
      current = readConfig(home)
    }
    if (!current)
      throw new HubError("Connector is not set up; run amira connector setup", 4, "not_configured")
    const draft = structuredClone(current)
    mutate(draft)
    if (!viaHub) return writeConfig(home, draft)
    const { version: _v, rev: _r, ...patch } = draft
    try {
      return (
        await hubCall<{ config: ConnectorConfig }>(home, { op: "config.patch", rev: current.rev, patch })
      ).config
    } catch (error) {
      if (error instanceof HubCallError && error.code === "conflict") continue
      if (error instanceof HubCallError && error.code === "invalid")
        throw new HubError(error.message, 2, "invalid")
      throw error
    }
  }
  throw new HubError("Config kept changing; try again")
}

async function hubRunning(home: string): Promise<boolean> {
  try {
    await hubCall(home, { op: "probe" }, { timeoutMs: 1500 })
    return true
  } catch {
    return false
  }
}

/** Hub calls whose failure means "not running" become a clear error (exit 1). */
async function needHub<T>(home: string, request: HubRequest): Promise<T> {
  try {
    return await hubCall<T>(home, request)
  } catch (error) {
    if (error instanceof HubCallError && error.code === "not_running")
      throw new HubError("The connector hub is not running; start it with amira connector start")
    if (error instanceof HubCallError && error.code === "not_found")
      throw new HubError(error.message, 1, "not_found")
    throw error
  }
}

function countdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}

async function runServe(ctx: PackageCommandContext, detached: boolean, deps: CommandDeps): Promise<number> {
  const probe = deps.probe ?? ((pid: number) => processIdentity(pid, ctx.runCommand))
  const identity = await probe(process.pid)
  const hub = new Hub({
    home: ctx.home,
    version: HUB_VERSION,
    identity: identity.kind === "alive" ? identity.identity : null,
    probe,
    ...defaultHubFactories({ amiraArgv: ctx.amiraArgv, env: deps.env }),
    secure: () => secureDir(ctx.home, ctx.runCommand),
    env: deps.env ?? process.env,
    ...(detached ? {} : { echo: (line: string) => ctx.stderr(`${line}\n`) }),
  })
  const stop = () => void hub.stop("signal")
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  const crash = (error: unknown) => {
    hub.log.error("hub", "uncaught error", { error: errorMessage(error) })
    void hub.stop("uncaught error")
  }
  process.on("uncaughtException", crash)
  try {
    await hub.start()
    if (!detached) ctx.stderr(`connector hub running (PID ${process.pid}); Ctrl+C stops it\n`)
    const code = await hub.done
    // The Feishu SDK leaves timers running; the hub must leave explicitly (spec §12.1).
    setTimeout(() => process.exit(code), 200).unref?.()
    return code
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    process.off("uncaughtException", crash)
  }
}

interface SetupValues {
  brand?: string
  "no-qr"?: boolean
  existing?: boolean
  "app-id"?: string
  "app-secret-stdin"?: boolean
  cwd?: string
  "group-policy"?: string
  "collect-group"?: boolean
  "no-collect-group"?: boolean
  exposure?: string
  "no-start"?: boolean
}

async function runSetup(
  ctx: PackageCommandContext,
  values: SetupValues,
  deps: CommandDeps,
  json: boolean,
): Promise<Record<string, unknown>> {
  const brand = values.brand ?? "feishu"
  if (brand !== "feishu" && brand !== "lark") throw usage("--brand must be feishu or lark")
  const preset = values["group-policy"] ?? "allowlist-mention"
  if (!(preset in POLICY_PRESETS))
    throw usage(`--group-policy must be one of ${Object.keys(POLICY_PRESETS).join(", ")}`)
  const exposure = values.exposure ?? "summary"
  if (!["summary", "full", "link-only"].includes(exposure))
    throw usage("--exposure must be summary, full or link-only")
  if (values["collect-group"] && values["no-collect-group"])
    throw usage("Choose --collect-group or --no-collect-group")
  const collect = !values["no-collect-group"]
  const cwd = path.resolve(ctx.cwd, values.cwd ?? ".")
  if (!isDirectory(cwd)) throw usage(`Not a directory: ${cwd}`)
  if (values.existing && (!values["app-id"] || !values["app-secret-stdin"]))
    throw usage("--existing needs --app-id cli_… and --app-secret-stdin (the secret on stdin)")
  if (!values.existing && (values["app-id"] || values["app-secret-stdin"]))
    throw usage("--app-id and --app-secret-stdin need --existing")
  if (values.existing && !/^cli_[0-9a-fA-F]{16}$/.test(values["app-id"]!))
    throw usage("--app-id must look like cli_ followed by 16 hex digits")
  const say = (text: string) => {
    if (!json) ctx.stdout(text)
  }
  const lark = await (deps.lark ?? loadLarkSetupDeps)()
  await secureDir(ctx.home, ctx.runCommand)

  let appId: string
  let appSecret: string
  let finalBrand: "feishu" | "lark" = brand
  if (values.existing) {
    appId = values["app-id"]!
    appSecret = (await stdinText(ctx)).trim()
    if (!appSecret) throw usage("No App Secret on stdin")
  } else {
    const controller = new AbortController()
    const start = await lark.beginRegistration({
      brand,
      collectGroupMessages: collect,
      signal: controller.signal,
    })
    const tty = deps.isTTY ?? Boolean(process.stdout.isTTY)
    const env = deps.env ?? process.env
    if (!json && tty && !values["no-qr"]) {
      const qr = lark.renderQr(start.url, {
        width: deps.columns ?? process.stdout.columns ?? 80,
        height: 200,
        darkBackground: true,
        ansi: !env.NO_COLOR && env.TERM !== "dumb",
        asciiOnly: env.TERM === "dumb",
      })
      if (qr.lines.length)
        say(
          `\nScan with ${brand === "lark" ? "Lark" : "Feishu"} to create the Amira bot:\n\n${qr.lines.join("\n")}\n\n`,
        )
      else say("\nThe terminal is too narrow for the QR code; open the link instead.\n")
    }
    say(`Open: ${start.url}\nCode: ${start.userCode}\n`)
    if (json)
      ctx.stderr(
        `${JSON.stringify({ url: start.url, userCode: start.userCode, expiresAt: start.expiresAt })}\n`,
      )
    const onTick = (p: RegistrationPoll) => {
      if (!json && tty && (p.state === "pending" || p.state === "slow_down"))
        ctx.stdout(`\rWaiting for the scan · expires in ${countdown(start.expiresAt - Date.now())}   `)
    }
    const result = await lark.waitForRegistration(start, { onTick, signal: controller.signal })
    if (tty && !json) ctx.stdout("\n")
    if (result.state !== "done") {
      const why =
        result.state === "denied"
          ? "The request was declined in the app"
          : result.state === "expired"
            ? "The code expired; run setup again for a new one"
            : result.state === "error"
              ? result.message
              : "Registration did not finish"
      throw new HubError(why)
    }
    appId = result.appId
    appSecret = result.appSecret
    finalBrand = result.brand
  }

  // Write credentials first: a later failure must not lose a freshly created app.
  writeLarkCredentials(ctx.home, { appId, appSecret, brand: finalBrand })
  const check = await lark.checkLarkApp({ appId, appSecret, brand: finalBrand })
  if (!check.ok && check.reason !== "not_ready") throw new HubError(describeCheck(check))
  if (!check.ok) say(`Warning: ${describeCheck(check)}\n`)
  const policy: ResponsePolicy = { ...POLICY_PRESETS[preset as keyof typeof POLICY_PRESETS] }
  const base = readConfig(ctx.home) ?? freshConfig(cwd)
  const config = writeConfig(
    ctx.home,
    mergePatch(base, {
      platforms: {
        lark: {
          enabled: true,
          appId,
          brand: finalBrand,
          collectGroupMessages: collect,
          ...(check.ok
            ? { botOpenId: check.bot.openId, ...(check.bot.name ? { botName: check.bot.name } : {}) }
            : {}),
        },
      },
      defaults: { cwd, exposure, group: policy },
    }),
  )
  say(`Saved ${maskAppId(appId)} (${finalBrand})${check.ok ? ` · ${describeCheck(check)}` : ""}\n`)
  let started = false
  let claim: ClaimResult | undefined
  if (!values["no-start"]) {
    if (await hubRunning(ctx.home))
      await stopHub({ home: ctx.home, probe: deps.probe ?? ((pid) => processIdentity(pid, ctx.runCommand)) })
    await startHub({
      home: ctx.home,
      amiraArgv: ctx.amiraArgv,
      cwd: ctx.cwd,
      env: deps.env,
      spawn: deps.spawn,
      timeoutMs: deps.startTimeoutMs,
      pollMs: deps.pollMs,
    })
    started = true
    if (!config.owner) {
      claim = await hubCall<ClaimResult>(ctx.home, { op: "claim.create" })
      say(`Hub started. DM the bot this code to become its owner: ${claim.code} (expires in 60 min)\n`)
    } else say("Hub started.\n")
  } else say("Start the hub with: amira connector start\n")
  return {
    appId: maskAppId(appId),
    brand: finalBrand,
    bot: check.ok ? { name: check.bot.name ?? null, openId: check.bot.openId } : null,
    ready: check.ok,
    cwd,
    groupPolicy: preset,
    exposure,
    collectGroupMessages: collect,
    started,
    ...(claim ? { claim } : {}),
  }
}

function readLogTail(file: string, n: number): string[] {
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-n)
}

export function formatLogLine(line: string): string {
  try {
    const { at, level, scope, msg, ...rest } = JSON.parse(line) as Record<string, unknown>
    const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : ""
    return `${new Date(Number(at)).toISOString()} ${String(level).padEnd(5)} ${String(scope)}: ${String(msg)}${extra}`
  } catch {
    return line
  }
}

export async function runConnectorCommand(
  ctx: PackageCommandContext,
  deps: CommandDeps = {},
): Promise<number> {
  let json = ctx.argv.includes("--json")
  const probe = deps.probe ?? ((pid: number) => processIdentity(pid, ctx.runCommand))
  const env = deps.env ?? process.env
  try {
    let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] }
    try {
      parsed = parseArgs({ args: ctx.argv, options: OPTIONS, allowPositionals: true, strict: true })
    } catch (error) {
      throw usage(errorMessage(error))
    }
    const values = parsed.values as SetupValues & {
      json?: boolean
      help?: boolean
      detached?: boolean
      follow?: boolean
      lines?: string
      approver?: boolean
    }
    json = values.json === true
    const [sub, ...args] = parsed.positionals
    if (!sub || sub === "help" || values.help) {
      ctx.stdout(json ? `${JSON.stringify({ help: USAGE })}\n` : `${USAGE}\n`)
      return 0
    }
    const allowed = ALLOWED[sub]
    if (!allowed) throw usage(`Unknown connector command: ${sub}. Run amira connector --help`)
    for (const key of Object.keys(values))
      if (key !== "json" && key !== "help" && !allowed.includes(key))
        throw usage(`--${key} is not an option for ${sub}`)
    const arity = (min: number, max = min) => {
      if (args.length < min || args.length > max)
        throw usage(`Invalid arguments for ${sub}. Run amira connector --help`)
    }
    const emit = (result: unknown, text: string) => ctx.stdout(json ? `${JSON.stringify(result)}\n` : text)
    const home = ctx.home
    const launch = {
      home,
      amiraArgv: ctx.amiraArgv,
      cwd: ctx.cwd,
      env,
      spawn: deps.spawn,
      timeoutMs: deps.startTimeoutMs,
      pollMs: deps.pollMs,
    }

    switch (sub) {
      case "serve":
        arity(0)
        return await (deps.serve ?? ((c, d) => runServe(c, d, deps)))(ctx, values.detached === true)
      case "setup": {
        arity(0)
        const result = await runSetup(ctx, values, deps, json)
        if (json) ctx.stdout(`${JSON.stringify(result)}\n`)
        return 0
      }
      case "start": {
        arity(0)
        const status = await startHub(launch)
        emit({ started: true, status }, formatStatus(status))
        return 0
      }
      case "stop": {
        arity(0)
        const result = await stopHub({ home, probe })
        emit(result, result.wasRunning ? "Hub stopped.\n" : "Hub was not running.\n")
        return 0
      }
      case "restart": {
        arity(0)
        await stopHub({ home, probe })
        const status = await startHub(launch)
        emit({ restarted: true, status }, formatStatus(status))
        return 0
      }
      case "status": {
        arity(0)
        const config = readConfig(home)
        const info = readHubInfo(home)
        const summary = configSummary(config)
        try {
          const status = await hubCall<HubStatus>(home, { op: "status" }, { timeoutMs: 3000 })
          emit({ running: true, status, config: summary }, formatStatus(status))
          return 0
        } catch {
          const lines = [
            `hub: stopped${info?.lastError ? ` (last error: ${info.lastError})` : ""}`,
            summary.platform
              ? `platform: ${summary.platform.brand} ${summary.platform.appId}${summary.platform.bot ? ` · bot ${summary.platform.bot}` : ""} · workspace ${summary.cwd}`
              : "not set up: run amira connector setup, or /connector in Amira",
          ]
          emit(
            { running: false, hub: info ? publicHubInfo(info) : null, config: summary },
            `${lines.join("\n")}\n`,
          )
          return summary.configured ? 0 : 4
        }
      }
      case "logs": {
        arity(0)
        const n = values.lines === undefined ? 200 : Number(values.lines)
        if (!Number.isInteger(n) || n <= 0) throw usage("-n must be a positive whole number")
        const file = paths(home).log
        const print = (lines: string[]) => {
          for (const line of lines) ctx.stdout(json ? `${line}\n` : `${formatLogLine(line)}\n`)
        }
        print(readLogTail(file, n))
        if (!values.follow) return 0
        let size = existsSync(file) ? statSync(file).size : 0
        while (!deps.signal?.aborted) {
          await new Promise((r) => setTimeout(r, deps.pollMs ?? 500))
          const now = existsSync(file) ? statSync(file).size : 0
          if (now < size) size = 0 // rotated
          if (now > size) {
            const text = readFileSync(file).subarray(size).toString("utf8")
            size = now
            print(text.split("\n").filter(Boolean))
          }
        }
        return 0
      }
      case "config": {
        const [action, key, raw] = args
        if (action === "get") {
          arity(1, 2)
          const config = readConfig(home)
          if (!config)
            throw new HubError("Connector is not set up; run amira connector setup", 4, "not_configured")
          const value = getPath(config, key)
          if (value === undefined) throw new HubError(`No config value at ${key}`, 1, "not_found")
          ctx.stdout(`${JSON.stringify(value, null, json ? undefined : 2)}\n`)
          return 0
        }
        if (action === "set") {
          arity(3)
          let value: unknown
          try {
            value = JSON.parse(raw!)
          } catch {
            throw usage("The value must be JSON, e.g. '\"summary\"', 4 or '[\"lark:ou_x\"]'")
          }
          const patch = patchAt(key!, value)
          const written = await updateConfig(home, (draft) => Object.assign(draft, mergePatch(draft, patch)))
          emit({ rev: written.rev, value: getPath(written, key) }, `Set ${key} (rev ${written.rev}).\n`)
          return 0
        }
        throw usage("Use config get [path] or config set <path> <json>")
      }
      case "allow":
      case "deny": {
        arity(1)
        const user = args[0]!
        if (!USER_KEY.test(user)) throw usage("A user key looks like lark:ou_xxx")
        const written = await updateConfig(home, (c) => {
          if (sub === "allow") {
            if (!c.allowFrom.includes(user)) c.allowFrom.push(user)
            if (values.approver && !c.approvers.includes(user)) c.approvers.push(user)
          } else {
            c.allowFrom = c.allowFrom.filter((u) => u !== user)
            c.approvers = c.approvers.filter((u) => u !== user)
          }
        })
        emit(
          { allowFrom: written.allowFrom, approvers: written.approvers },
          sub === "allow"
            ? `Allowed ${user}${values.approver ? " (approver)" : ""}.\n`
            : `Removed ${user}.\n`,
        )
        return 0
      }
      case "approvers": {
        arity(2)
        const [action, user] = args as [string, string]
        if (action !== "add" && action !== "remove") throw usage("Use approvers add|remove <userKey>")
        if (!USER_KEY.test(user)) throw usage("A user key looks like lark:ou_xxx")
        const written = await updateConfig(home, (c) => {
          if (action === "add") {
            if (!c.approvers.includes(user)) c.approvers.push(user)
            if (!c.allowFrom.includes(user)) c.allowFrom.push(user)
          } else c.approvers = c.approvers.filter((u) => u !== user)
        })
        emit(
          { approvers: written.approvers },
          `${action === "add" ? "Added" : "Removed"} approver ${user}.\n`,
        )
        return 0
      }
      case "pair": {
        const [action, code] = args
        const cutoff = Date.now() - 60 * 60_000
        if (action === "list") {
          arity(1)
          const pending = (await hubRunning(home))
            ? (await needHub<{ pending: PendingPair[] }>(home, { op: "pair.list" })).pending
            : (readConfig(home)?.pending ?? []).filter((p) => p.at >= cutoff)
          emit(
            { pending },
            pending.length
              ? `${pending.map((p) => `${p.code}  ${p.user}${p.name ? ` (${p.name})` : ""}  ${new Date(p.at).toLocaleTimeString()}`).join("\n")}\n`
              : "No pairing requests.\n",
          )
          return 0
        }
        if (action !== "approve" && action !== "deny")
          throw usage("Use pair list | approve <code> | deny <code>")
        arity(2)
        if (values.approver && action === "deny") throw usage("--approver goes with approve")
        let result: { user: string; name?: string }
        if (await hubRunning(home)) {
          const request: HubRequest =
            action === "approve"
              ? { op: "pair.approve", code: code!, approver: values.approver === true }
              : { op: "pair.deny", code: code! }
          result = await needHub(home, request)
        } else {
          const entry = readConfig(home)?.pending.find((p) => p.code === code && p.at >= cutoff)
          if (!entry) throw new HubError(`No pending pairing request with code ${code}`, 1, "not_found")
          await updateConfig(home, (c) => {
            c.pending = c.pending.filter((p) => p.code !== code)
            if (action === "approve" && !c.allowFrom.includes(entry.user)) c.allowFrom.push(entry.user)
            if (action === "approve" && values.approver && !c.approvers.includes(entry.user))
              c.approvers.push(entry.user)
          })
          result = entry
        }
        emit(
          { user: result.user, name: result.name ?? null, action, approver: values.approver === true },
          `${action === "approve" ? "Approved" : "Denied"} ${result.name ?? result.user}${values.approver ? " as approver" : ""}.\n`,
        )
        return 0
      }
      case "claim": {
        arity(0)
        const claim = await needHub<ClaimResult>(home, { op: "claim.create" })
        emit(claim, `DM the bot this code to become its owner: ${claim.code} (expires in 60 min)\n`)
        return 0
      }
      case "threads": {
        arity(0)
        const threads: HubThreadInfo[] = (await hubRunning(home))
          ? (await needHub<{ threads: HubThreadInfo[] }>(home, { op: "threads.list" })).threads
          : readThreadsFile(home).map((t) => ({
              thread: t.thread,
              chat: t.chat,
              ...(t.chatName ? { chatName: t.chatName } : {}),
              ...(t.title ? { title: t.title } : {}),
              state: "released" as const,
              cwd: t.cwd,
              ...(t.sessionId ? { sessionId: t.sessionId } : {}),
              lastActiveAt: t.lastActiveAt,
            }))
        emit(
          { threads },
          threads.length
            ? `${threads.map((t) => `${t.state.padEnd(8)} ${t.chatName ?? t.chat} · ${t.title ?? ""}\n         ${t.thread}  ${t.cwd}`).join("\n")}\n`
            : "No threads yet.\n",
        )
        return 0
      }
      case "thread": {
        arity(2)
        const [action, thread] = args as [string, string]
        if (action !== "stop" && action !== "release" && action !== "reset")
          throw usage("Use thread stop|release|reset <threadRef>")
        await needHub(home, { op: `thread.${action}`, thread })
        emit({ ok: true, action, thread }, `Done: ${action} ${thread}\n`)
        return 0
      }
      case "test": {
        arity(0)
        const creds = resolveLarkCredentials(home, env, readConfig(home))
        if (!creds)
          throw new HubError("No Feishu/Lark credentials; run amira connector setup", 4, "not_configured")
        const lark = await (deps.lark ?? loadLarkSetupDeps)()
        const check = await lark.checkLarkApp(creds)
        const result: ConnectionTestResult = check.ok
          ? { ok: true, bot: { name: check.bot.name, openId: check.bot.openId } }
          : { ok: false, message: check.message, consoleUrl: check.consoleUrl }
        emit(
          { ...result, appId: maskAppId(creds.appId), source: creds.source },
          `${check.ok ? "✓" : "✗"} ${describeCheck(check)}\n`,
        )
        return check.ok ? 0 : 1
      }
    }
    throw usage(`Unknown connector command: ${sub}`)
  } catch (error) {
    const exitCode = error instanceof HubError ? error.exitCode : 1
    const message = errorMessage(error).replace(/\b[a-f0-9]{64}\b/g, "[redacted]")
    if (json) ctx.stdout(`${JSON.stringify({ error: message, exitCode })}\n`)
    else ctx.stderr(`amira connector: ${message}\n`)
    return exitCode
  }
}

export default function connector(ctx: PackageCommandContext): Promise<number> {
  return runConnectorCommand(ctx)
}
