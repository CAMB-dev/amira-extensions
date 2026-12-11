/** Config changes from the CLI and the TUI: through the hub when it runs (so it applies them), directly otherwise. */
import type { ConfigPatch, ConnectorConfig } from "../store/schema.ts"
import { HubCallError, hubCall } from "./client.ts"
import { HubError, readConfig, writeConfig } from "./store.ts"

const isPlain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)

/** The patch that turns `before` into `after` under mergePatch rules (null deletes, arrays replace). */
export function diffPatch(before: unknown, after: unknown): unknown {
  if (!isPlain(before) || !isPlain(after)) return after
  const out: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(key in after) || after[key] === undefined) {
      if (key in before && before[key] !== undefined) out[key] = null
      continue
    }
    const b = before[key]
    const a = after[key]
    if (JSON.stringify(a) === JSON.stringify(b)) continue
    out[key] = isPlain(a) && isPlain(b) ? diffPatch(b, a) : a
  }
  return out
}

export async function hubRunning(home: string, timeoutMs = 1500): Promise<boolean> {
  try {
    await hubCall(home, { op: "probe" }, { timeoutMs })
    return true
  } catch {
    return false
  }
}

/** Read-modify-write with optimistic rev; retried on conflict. */
export async function updateConfigAnywhere(
  home: string,
  mutate: (config: ConnectorConfig) => void,
): Promise<ConnectorConfig> {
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
    const { version: _v, rev: _r, ...before } = current
    const { version: _v2, rev: _r2, ...after } = draft
    const patch = diffPatch(before, after) as ConfigPatch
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
  throw new HubError("Config kept changing elsewhere; try again", 1, "conflict")
}
