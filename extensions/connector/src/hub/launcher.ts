/**
 * Starting and stopping the background hub from the CLI and the TUI (spec §11.2). The TUI calls
 * these in-process rather than through runCommand: a hub spawned under runCommand would belong to
 * a process tree the host kills when the command (or Amira) exits.
 */
import { spawn } from "node:child_process"
import { HubCallError, hubCall } from "./client.ts"
import type { IdentityProbe } from "./lock.ts"
import { lockHolder } from "./lock.ts"
import type { HubStatus } from "./protocol.ts"
import type { ProbeResult } from "./results.ts"
import { errorMessage, HubError, readConfig, readHubInfo, resolveLarkCredentials } from "./store.ts"

export type SpawnDetached = (
  argv: string[],
  options: { cwd: string; env: Record<string, string | undefined> },
) => void

export const spawnDetached: SpawnDetached = (argv, options) => {
  const [command, ...args] = argv
  if (!command) throw new HubError("Amira invocation is unavailable")
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  })
  child.on("error", () => {})
  child.unref()
}

export interface LaunchOptions {
  home: string
  amiraArgv: string[]
  cwd: string
  env?: Record<string, string | undefined>
  spawn?: SpawnDetached
  timeoutMs?: number
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** What `start` needs before spawning: config.json and credentials. */
export function checkConfigured(home: string, env: Record<string, string | undefined> = process.env): void {
  const config = readConfig(home)
  if (!config?.platforms.lark?.enabled)
    throw new HubError(
      "Connector is not set up; run amira connector setup (or /connector in Amira)",
      4,
      "not_configured",
    )
  if (!resolveLarkCredentials(home, env, config))
    throw new HubError("No Feishu/Lark credentials; run amira connector setup", 4, "not_configured")
}

async function probe(home: string, timeoutMs = 1500): Promise<ProbeResult | undefined> {
  try {
    return await hubCall<ProbeResult>(home, { op: "probe" }, { timeoutMs })
  } catch {
    return undefined
  }
}

/** Spawns `amira connector serve --detached` and waits for an authenticated probe (≤ 30 s). */
export async function startHub(options: LaunchOptions): Promise<HubStatus> {
  const env = options.env ?? process.env
  checkConfigured(options.home, env)
  if (await probe(options.home)) throw new HubError("The connector hub is already running", 3, "running")
  const before = readHubInfo(options.home)?.startedAt
  ;(options.spawn ?? spawnDetached)([...options.amiraArgv, "connector", "serve", "--detached"], {
    cwd: options.cwd,
    env: { ...env, AMIRA_HOME: options.home },
  })
  const sleep = options.sleep ?? wait
  const deadline = Date.now() + (options.timeoutMs ?? 30_000)
  while (Date.now() < deadline) {
    await sleep(options.pollMs ?? 200)
    const info = readHubInfo(options.home)
    if (info && info.startedAt !== before && info.status === "stopped")
      throw new HubError(`The hub stopped during startup${info.lastError ? `: ${info.lastError}` : ""}`)
    const ready = await probe(options.home)
    if (ready?.ready) return hubCall<HubStatus>(options.home, { op: "status" })
  }
  throw new HubError(
    `The hub did not answer within ${Math.round((options.timeoutMs ?? 30_000) / 1000)} s; see amira connector logs`,
  )
}

export interface StopOptions {
  home: string
  probe: IdentityProbe
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  kill?: (pid: number) => void
}

/** IPC stop → wait for the lock to go (≤ 10 s) → kill hub.json's PID only if its identity still matches. */
export async function stopHub(options: StopOptions): Promise<{ wasRunning: boolean; killed: boolean }> {
  const sleep = options.sleep ?? wait
  const holder = await lockHolder(options.home, options.probe)
  let asked = false
  try {
    await hubCall(options.home, { op: "stop" }, { timeoutMs: 5000 })
    asked = true
  } catch (error) {
    if (!(error instanceof HubCallError) || error.code !== "not_running") {
      // Unreachable or broken; fall through to the lock check.
    }
  }
  if (!asked && !holder) return { wasRunning: false, killed: false }
  const deadline = Date.now() + (options.timeoutMs ?? 10_000)
  while (Date.now() < deadline) {
    if (!(await lockHolder(options.home, options.probe))) return { wasRunning: true, killed: false }
    await sleep(200)
  }
  const info = readHubInfo(options.home)
  const still = await lockHolder(options.home, options.probe)
  if (!still) return { wasRunning: true, killed: false }
  const identity = await options.probe(still.pid)
  if (
    info &&
    info.pid === still.pid &&
    identity.kind === "alive" &&
    info.identity !== null &&
    identity.identity === info.identity
  ) {
    try {
      ;(options.kill ?? ((pid) => process.kill(pid, "SIGTERM")))(still.pid)
      return { wasRunning: true, killed: true }
    } catch (error) {
      throw new HubError(`Cannot stop the hub (PID ${still.pid}): ${errorMessage(error)}`)
    }
  }
  throw new HubError(`The hub (PID ${still.pid}) did not stop and its identity could not be confirmed`)
}
