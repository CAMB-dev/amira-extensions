/** The status-bar item (spec §14.2): `Feishu ● 2`, `Feishu ○ stopped`, `· 1 pending`. */
import type { StatusItem, StatusTone } from "@amira/api"
import type { ConnectorControlApi, Snapshot } from "./control.ts"

export function platformLabel(snap: Snapshot | undefined): string {
  return snap?.config?.platforms.lark?.brand === "lark" ? "Lark" : "Feishu"
}

export function statusView(snap: Snapshot | undefined): { text: string | undefined; tone: StatusTone } {
  if (!snap?.configured) return { text: undefined, tone: "muted" }
  const label = platformLabel(snap)
  const pending = snap.status ? snap.status.pendingApprovals + snap.status.pendingPairs : snap.pending.length
  const suffix = pending ? ` · ${pending} pending` : ""
  if (!snap.running || !snap.status) return { text: `${label} ○ stopped${suffix}`, tone: "warning" }
  if (snap.status.state === "auth_failed") return { text: `${label} ● auth failed${suffix}`, tone: "error" }
  if (snap.status.state === "starting" || snap.status.state === "stopping")
    return { text: `${label} ◌ ${snap.status.state}${suffix}`, tone: "muted" }
  const health = snap.status.platforms[0]?.health.state
  if (health && health !== "connected")
    return {
      text: `${label} ◌ ${health.replace("_", " ")}${suffix}`,
      tone: health === "auth_failed" ? "error" : "warning",
    }
  return { text: `${label} ● ${snap.status.sessions.active}${suffix}`, tone: pending ? "warning" : "success" }
}

export interface StatusPoller {
  item: StatusItem
  latest(): Snapshot | undefined
  refresh(): Promise<void>
  stop(): void
}

/**
 * Polls every 10 s (hub.json, then IPC status only when the hub claims to run). Tells the user
 * about new pairing requests and a completed owner claim through `notify`.
 */
export function createStatusPoller(opts: {
  control: ConnectorControlApi
  visible: () => boolean
  requestRender: () => void
  notify: (text: string) => void
  intervalMs?: number
}): StatusPoller {
  let snap: Snapshot | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let inflight: Promise<void> | undefined
  const refresh = () => {
    inflight ??= (async () => {
      try {
        const next = await opts.control.snapshot()
        const before = snap
        snap = next
        if (before) {
          const newPairs = next.pending.filter((p) => !before.pending.some((q) => q.code === p.code))
          if (newPairs.length)
            opts.notify(
              `Connector: ${newPairs.length === 1 ? `${newPairs[0]!.name ?? newPairs[0]!.user} asks` : `${newPairs.length} people ask`} to use Amira in chat — /connector to review`,
            )
          if (!before.config?.owner && next.config?.owner)
            opts.notify(`Connector: ${next.config.owner} is now the owner of the bot`)
        }
        opts.requestRender()
      } catch {
        // Status is best-effort.
      } finally {
        inflight = undefined
      }
    })()
    return inflight
  }
  void refresh()
  timer = setInterval(() => void refresh(), opts.intervalMs ?? 10_000)
  ;(timer as { unref?: () => void }).unref?.()
  return {
    item: {
      id: "connector",
      align: "right",
      priority: 5,
      tone: () => statusView(snap).tone,
      text: () => (opts.visible() ? statusView(snap).text : undefined),
    },
    latest: () => snap,
    refresh,
    stop() {
      clearInterval(timer)
      timer = undefined
    },
  }
}
