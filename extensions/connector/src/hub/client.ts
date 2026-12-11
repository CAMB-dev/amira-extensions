/** hubCall() for the TUI and the CLI: reads hub.json for the endpoint and token, one call per connection. */
import type { HubRequest, HubStatus, HubWatchResult } from "./protocol.ts"
import { HUB_WATCH_MAX_MS } from "./protocol.ts"
import { readHubInfo } from "./store.ts"
import { callHubRaw, HubCallError } from "./transport.ts"

export { HubCallError } from "./transport.ts"

export interface HubCallOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export async function hubCall<T = unknown>(
  home: string,
  request: HubRequest,
  options: HubCallOptions = {},
): Promise<T> {
  const info = readHubInfo(home)
  if (!info || info.status === "stopped")
    throw new HubCallError(
      "not_running",
      "The connector hub is not running; start it with amira connector start",
    )
  const timeoutMs =
    options.timeoutMs ??
    (request.op === "watch"
      ? Math.min(request.timeoutMs ?? HUB_WATCH_MAX_MS, HUB_WATCH_MAX_MS) + 5000
      : request.op === "connection.test"
        ? 30_000
        : 15_000)
  return callHubRaw<T>(info.endpoint, info.token, request, { ...options, timeoutMs })
}

export const hubStatus = (home: string, options?: HubCallOptions) =>
  hubCall<HubStatus>(home, { op: "status" }, options)

export const hubWatch = (home: string, sinceSeq: number, timeoutMs: number, signal?: AbortSignal) =>
  hubCall<HubWatchResult>(home, { op: "watch", sinceSeq, timeoutMs }, { signal })

/** True when an authenticated probe answers within the timeout. */
export async function hubAlive(home: string, timeoutMs = 1500): Promise<boolean> {
  try {
    await hubCall(home, { op: "probe" }, { timeoutMs })
    return true
  } catch {
    return false
  }
}
