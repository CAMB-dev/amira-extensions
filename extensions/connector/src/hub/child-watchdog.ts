/**
 * A chat session (`amira --rpc` run by the hub) ends itself when the hub is gone. The hub kills
 * its children on a clean stop, but not when it is hard-killed (Task Manager, a crash, or
 * `connector stop` falling back to TerminateProcess), and Amira's rpc mode lets a running turn
 * finish after stdin closes. A child left behind would keep running tools nobody can see or stop,
 * and the next hub would resume the same session in a second process.
 */

/** Set by the pool on every child: the hub's PID. */
export const HUB_PID_ENV = "AMIRA_CONNECTOR_HUB_PID"
export const HUB_WATCH_INTERVAL_MS = 2000

/** Whether a process exists (EPERM: it exists but belongs to someone else). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

export interface HubWatchOptions {
  pid: number
  onGone(): void
  intervalMs?: number
  isAlive?: (pid: number) => boolean
}

/** Polls the hub PID; calls onGone once when it has gone. Returns the stop function. */
export function watchHub(opts: HubWatchOptions): () => void {
  const isAlive = opts.isAlive ?? processAlive
  const timer = setInterval(() => {
    if (isAlive(opts.pid)) return
    clearInterval(timer)
    opts.onGone()
  }, opts.intervalMs ?? HUB_WATCH_INTERVAL_MS)
  // The watchdog never keeps a session alive on its own.
  ;(timer as { unref?: () => void }).unref?.()
  return () => clearInterval(timer)
}

/** In a chat session: exit when the hub that started it is gone. No-op without the env var. */
export function watchHubFromEnv(
  env: Record<string, string | undefined> = process.env,
): (() => void) | undefined {
  const pid = Number(env[HUB_PID_ENV])
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  return watchHub({
    pid,
    onGone: () => {
      try {
        process.stderr.write(`connector: the hub (PID ${pid}) is gone; ending this chat session\n`)
      } catch {}
      process.exit(1)
    },
  })
}
