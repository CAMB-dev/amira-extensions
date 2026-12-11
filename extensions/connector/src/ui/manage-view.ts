/**
 * `connector.manage` (spec §14.5): a full-screen view with five tabs. It edits through the hub
 * when it runs and through config.json otherwise. Forms and dialogs cannot cover a full-screen
 * view (U4), so every question here is a view prompt or confirm; credentials are not edited here
 * (no masked prompt, U2): `u` closes the view and runs setup again.
 */
import type {
  UiContext,
  UiControl,
  UiEvent,
  UiNode,
  UiTreeItem,
  ViewDefinition,
  ViewInput,
  ViewLine,
  ViewSegment,
} from "@amira/api"
import type { ThreadRef } from "../core/types.ts"
import type { HubEvent } from "../hub/protocol.ts"
import type { HubTailEntry, HubThreadInfo } from "../hub/results.ts"
import { errorMessage, isDirectory } from "../hub/store.ts"
import {
  type ConnectorConfig,
  POLICY_PRESETS,
  type PolicyPreset,
  presetOf,
  type ResponsePolicy,
} from "../store/schema.ts"
import type { ConnectorControlApi, LogEntry, Snapshot } from "./control.ts"
import { platformLabel } from "./status-item.ts"

export const MANAGE_VIEW = "connector.manage"
export type ManageTab = "overview" | "threads" | "response" | "access" | "logs"
export const TABS: { key: ManageTab; label: string }[] = [
  { key: "overview", label: "Overview" },
  { key: "threads", label: "Threads" },
  { key: "response", label: "Response" },
  { key: "access", label: "Access" },
  { key: "logs", label: "Logs" },
]

export type Banner =
  | { kind: "claim"; code: string; expiresAt: number }
  | { kind: "claimed"; owner: string; name?: string }
  | { kind: "start" }

export type Tone = "success" | "warning" | "error" | "muted"

export interface ManageData {
  snap: Snapshot
  tab: ManageTab
  selected: Partial<Record<"threads" | "response" | "access", string>>
  notice?: { text: string; tone: Tone }
  banner?: Banner
  logs: LogEntry[]
  warnOnly: boolean
  busy?: string
  /** The TUI's working directory, for `.` (use the current directory). */
  cwd: string
  control: ConnectorControlApi
  cursor: number
  watchAbort?: AbortController
  view?: UiControl
  /** Closes the view and runs setup again (`u`). */
  onResetup?: () => void
  /**
   * A pairing request or an owner claim arrived. The status poller re-reads the hub and notifies,
   * so the manager does not notify too (it would say everything twice).
   */
  onAccess?: () => void
  /** hub.log lines read on open that the watch ring may send again. */
  replay?: LogEntry[]
  /** The page on screen (undefined at the root); a thread page reloads its tail while shown. */
  page?: ManagePage
  tailTimer?: ReturnType<typeof setInterval>
}

export type ManagePage =
  | { kind: "logs"; entries: LogEntry[] }
  | {
      kind: "tail"
      thread: ThreadRef
      title: string
      entries: HubTailEntry[]
      error?: string
      /** Sent text the hub answered "queued" for, until the session takes it or it fails. */
      queued?: string[]
    }

export const GROUP_PRESETS: { preset: PolicyPreset; label: string }[] = [
  { preset: "allowlist-mention", label: "Allowlisted people, when they @ the bot" },
  { preset: "allowlist", label: "Allowlisted people, any message" },
  { preset: "mention-only", label: "Anyone who @s the bot" },
  { preset: "respond-all", label: "Anyone, any message (not recommended)" },
  { preset: "record-only", label: "Record only, never respond" },
]
export const DM_PRESETS: { preset: PolicyPreset; label: string }[] = [
  { preset: "allowlist", label: "Allowlisted people" },
  { preset: "respond-all", label: "Anyone (not recommended)" },
  { preset: "record-only", label: "Record only, never respond" },
]
export const EXPOSURES: { value: ConnectorConfig["defaults"]["exposure"]; label: string }[] = [
  { value: "summary", label: "Summary: tool names and short titles" },
  { value: "full", label: "Full: tool output excerpts too" },
  { value: "link-only", label: "Link only: one short message when a turn ends" },
]

const presetLabel = (policy: ResponsePolicy | undefined, dm = false): string => {
  if (!policy) return "inherits the group default"
  const preset = presetOf(policy)
  const list = dm ? DM_PRESETS : GROUP_PRESETS
  return list.find((p) => p.preset === preset)?.label ?? `${policy.mode}, ${policy.who}, ${policy.trigger}`
}

const muted = (text: string): ViewSegment => ({ kind: "muted", text })
const plain = (text: string): ViewSegment => ({ kind: "text", text })
/** One cell of padding inside a box, like the transcript's cards. */
const padded = (node: UiNode): UiNode => ({
  type: "row",
  children: [{ node: { type: "spacer" }, size: 1 }, { node }, { node: { type: "spacer" }, size: 1 }],
})
const hint = (text: string): UiNode => ({ type: "text", lines: [{ kind: "muted", text, wrap: true }] })
const radio = (on: boolean): ViewSegment[] => [{ kind: on ? "accent" : "muted", text: on ? "◉ " : "○ " }]

function stateChip(snap: Snapshot): ViewSegment {
  if (!snap.running || !snap.status) return { kind: "chip", text: "stopped", tone: "warning" }
  const s = snap.status.state
  if (s === "running") return { kind: "chip", text: "running", tone: "success" }
  if (s === "auth_failed") return { kind: "chip", text: "auth failed", tone: "danger" }
  return { kind: "chip", text: s, tone: "info" }
}

// ---------- tabs ----------

function overviewTab(data: ManageData, width = 100): UiNode {
  const { snap } = data
  const status = snap.status
  const hub: ViewLine[] = []
  if (status) {
    hub.push({
      kind: "segments",
      parts: [
        stateChip(snap),
        plain(`  PID ${status.pid} · up `),
        { kind: "elapsed", since: status.startedAt, tone: "text" },
        muted(` · v${status.version}`),
      ],
    })
  } else {
    hub.push({
      kind: "segments",
      parts: [stateChip(snap), muted("  The hub is not running. Press s to start it.")],
    })
  }
  const lastError = status?.lastError ?? snap.info?.lastError
  if (lastError) hub.push({ kind: "error", text: lastError, wrap: true })
  if (snap.configError) hub.push({ kind: "error", text: snap.configError, wrap: true })

  const lark = snap.config?.platforms.lark
  const rows: { key: string; cells: Record<string, string | ViewSegment[]> }[] = (
    status?.platforms ?? []
  ).map((p) => ({
    key: p.id,
    cells: {
      platform: platformLabel(snap),
      bot: p.bot?.name ?? lark?.botName ?? "—",
      state: [
        {
          kind:
            p.health.state === "connected"
              ? "success"
              : p.health.state === "auth_failed"
                ? "error"
                : "warning",
          text: p.health.state.replace("_", " "),
        } satisfies ViewSegment,
      ],
      collect: p.collect === "all" ? "all messages" : p.collect === "mentions" ? "@ only" : "unknown yet",
      last: p.health.lastEventAt
        ? [{ kind: "elapsed", since: p.health.lastEventAt } satisfies ViewSegment, muted(" ago")]
        : "—",
    },
  }))
  if (!rows.length && lark)
    rows.push({
      key: "lark",
      cells: {
        platform: platformLabel(snap),
        bot: lark.botName ?? "—",
        state: [muted("offline")],
        collect: lark.collectGroupMessages ? "all (requested)" : "@ only",
        last: "—",
      },
    })
  const sessions = status?.sessions
  const pendingPairs = status ? status.pendingPairs : snap.pending.length
  const sessionLines: ViewLine[] = [
    {
      kind: "segments",
      parts: sessions
        ? [
            plain(`${sessions.active} active · ${sessions.busy} busy · ${sessions.queued} queued`),
            muted(` · max ${sessions.max}`),
          ]
        : [muted(`No sessions while the hub is stopped · max ${snap.config?.sessions.maxChildren ?? 4}`)],
    },
    {
      kind: "segments",
      parts: [
        plain("Pending: "),
        {
          kind: status?.pendingApprovals ? "warning" : "text",
          text: `${status?.pendingApprovals ?? 0} ${status?.pendingApprovals === 1 ? "approval" : "approvals"}`,
        },
        plain(" · "),
        {
          kind: pendingPairs ? "warning" : "text",
          text: `${pendingPairs} pairing ${pendingPairs === 1 ? "request" : "requests"}`,
        },
      ],
    },
    // Segments are cut, not wrapped: the box has a fixed height.
    { kind: "segments", parts: [muted("Workspace: "), plain(snap.config?.defaults.cwd ?? "—")] },
  ]
  return {
    type: "column",
    gap: 0,
    children: [
      {
        node: { type: "box", title: "Hub", child: padded({ type: "text", lines: hub }) },
        // Error lines wrap inside the box; count their rows so the box fits them.
        size:
          hub.reduce(
            (n, l) =>
              n +
              ("wrap" in l && l.wrap && "text" in l
                ? Math.max(1, Math.ceil(l.text.length / Math.max(10, width - 6)))
                : 1),
            0,
          ) + 2,
      },
      {
        node: {
          type: "box",
          title: "Connection",
          child: padded({
            type: "table",
            columns: [
              { key: "platform", label: "Platform", size: 10 },
              { key: "bot", label: "Bot", size: "fill" },
              { key: "state", label: "State", size: 14 },
              { key: "collect", label: "Collect", size: 16 },
              { key: "last", label: "Last event", size: 12, align: "right" },
            ],
            rows,
          }),
        },
        size: rows.length + 3,
      },
      {
        node: { type: "box", title: "Sessions", child: padded({ type: "text", lines: sessionLines }) },
        size: sessionLines.length + 2,
      },
      { node: { type: "spacer" } },
      {
        node: hint("s start · x stop · r restart · t test connection · l hub log · u set up again"),
        size: 1,
      },
    ],
  }
}

function threadBadge(t: HubThreadInfo): ViewSegment {
  switch (t.state) {
    case "working":
      return { kind: "badge", state: "working", label: "working", pad: true }
    case "blocked":
      return { kind: "badge", state: "paused", label: "blocked", pad: true }
    case "idle":
      return { kind: "badge", state: "idle", label: "idle", pad: true }
    default:
      return { kind: "badge", state: "queued", label: "released", pad: true }
  }
}

/** A directory short enough for a row's aside, which otherwise crowds out the row itself. */
export function shortPath(dir: string, max = 32): string {
  if (dir.length <= max) return dir
  const sep = dir.includes("\\") ? "\\" : "/"
  const parts = dir.split(/[\\/]/).filter(Boolean)
  let tail = parts.pop() ?? dir
  while (parts.length && tail.length + parts[parts.length - 1]!.length + 3 <= max)
    tail = `${parts.pop()}${sep}${tail}`
  const short = `…${sep}${tail}`
  return short.length <= max ? short : `…${tail.slice(-(max - 1))}`
}

export function threadTree(threads: HubThreadInfo[]): UiTreeItem[] {
  const chats = new Map<string, HubThreadInfo[]>()
  for (const t of [...threads].sort((a, b) => b.lastActiveAt - a.lastActiveAt)) {
    const list = chats.get(t.chat) ?? []
    list.push(t)
    chats.set(t.chat, list)
  }
  return [...chats.entries()].map(([chat, list]) => {
    const dm = list[0]!.chatType === "dm" || list[0]!.thread.endsWith(":dm")
    return {
      key: `chat|${chat}`,
      row: [plain(list[0]!.chatName ?? (dm ? "Direct message" : chat))],
      aside: [muted(`${list.length} ${list.length === 1 ? "thread" : "threads"}${dm ? " · DM" : ""}`)],
      rail: true,
      children: list.map((t) => ({
        key: t.thread,
        row: [
          threadBadge(t),
          plain(` ${t.title ?? (dm ? "Direct message" : "Thread")}`),
          ...(t.muted ? [muted(" · muted")] : []),
        ],
        aside: [muted(shortPath(t.cwd))],
      })),
    }
  })
}

function threadsTab(data: ManageData): UiNode {
  const threads = data.snap.threads
  return {
    type: "column",
    children: [
      {
        node: threads.length
          ? { type: "tree", id: "threads", items: threadTree(threads), expanded: "all" }
          : {
              type: "text",
              lines: [
                { kind: "muted", text: "No chat threads yet." },
                {
                  kind: "muted",
                  text: "DM the bot, or @ it in a group, to start one. Each thread gets its own Amira session.",
                  wrap: true,
                },
              ],
            },
      },
      {
        node: hint(
          data.snap.running
            ? "Enter recent activity · x stop the turn · r release the process · n new session · m mute"
            : "The hub is stopped: threads are read-only.",
        ),
        size: 1,
      },
    ],
  }
}

function policyChildren(
  scope: string,
  current: ResponsePolicy | undefined,
  list: typeof GROUP_PRESETS,
  inherit = false,
) {
  const active = current ? presetOf(current) : undefined
  const items: UiTreeItem[] = []
  if (inherit)
    items.push({ key: `pol|${scope}|inherit`, node: radio(!current), row: [plain("Use the group default")] })
  for (const p of list)
    items.push({
      key: `pol|${scope}|${p.preset}`,
      node: radio(Boolean(current) && active === p.preset),
      row: [p.preset === "respond-all" ? { kind: "warning", text: p.label } : plain(p.label)],
    })
  return items
}

export function chatKeys(snap: Snapshot): { key: string; name: string }[] {
  const out = new Map<string, string>()
  for (const [key, chat] of Object.entries(snap.config?.chats ?? {})) out.set(key, chat.name ?? key)
  for (const t of snap.threads)
    if (!t.thread.endsWith(":dm") && t.chatType !== "dm" && !out.has(t.chat))
      out.set(t.chat, t.chatName ?? t.chat)
    else if (out.get(t.chat) === t.chat && t.chatName) out.set(t.chat, t.chatName)
  return [...out.entries()].map(([key, name]) => ({ key, name }))
}

function responseTab(data: ManageData): UiNode {
  const config = data.snap.config
  if (!config) return hint("Set up the connector first (u).")
  const chats = chatKeys(data.snap)
  const items: UiTreeItem[] = [
    {
      key: "dm",
      row: [plain("Direct messages")],
      aside: [muted(presetLabel(config.defaults.dm, true))],
      children: policyChildren("dm", config.defaults.dm, DM_PRESETS),
    },
    {
      key: "group",
      row: [plain("Groups (default)")],
      aside: [muted(presetLabel(config.defaults.group))],
      children: policyChildren("group", config.defaults.group, GROUP_PRESETS),
    },
    {
      key: "exposure",
      row: [plain("What chat shows of a turn")],
      aside: [muted(config.defaults.exposure)],
      children: EXPOSURES.map((e) => ({
        key: `exp|${e.value}`,
        node: radio(config.defaults.exposure === e.value),
        row: [plain(e.label)],
      })),
    },
    {
      key: "chats",
      row: [plain("Per-group overrides")],
      aside: [muted(chats.length ? `${chats.length}` : "none yet")],
      children: chats.map(({ key, name }) => {
        const chat = config.chats[key]
        return {
          key: `chat|${key}`,
          row: [plain(name)],
          aside: [muted(`${presetLabel(chat?.policy)}${chat?.cwd ? ` · ${shortPath(chat.cwd)}` : ""}`)],
          children: policyChildren(`chat:${key}`, chat?.policy, GROUP_PRESETS, true),
        }
      }),
    },
  ]
  return {
    type: "column",
    children: [
      { node: { type: "tree", id: "response", items, expanded: "all" } },
      {
        node: hint(
          "Enter choose · c workspace for the selected group · . use the current directory · Chat sessions use this terminal's permission mode and rules.",
        ),
        size: 2,
      },
    ],
  }
}

function accessTab(data: ManageData): UiNode {
  const config = data.snap.config
  if (!config) return hint("Set up the connector first (u).")
  const pending = data.snap.pending
  const items: UiTreeItem[] = [
    {
      key: "owner",
      row: config.owner
        ? [plain("Owner  "), { kind: "accent", text: config.owner }]
        : [{ kind: "warning", text: "No owner yet" }],
      aside: [muted("o new claim code")],
    },
    {
      key: "allow",
      row: [plain(`Allowlist (${config.allowFrom.length})`)],
      aside: [muted("a add")],
      children: config.allowFrom.map((user) => ({
        key: `user|${user}`,
        row: [plain(user)],
        aside: [
          ...(config.owner === user
            ? [{ kind: "chip", text: "owner", tone: "accent" } satisfies ViewSegment]
            : []),
          ...(config.approvers.includes(user)
            ? [{ kind: "chip", text: "approver", tone: "info" } satisfies ViewSegment]
            : []),
        ],
      })),
    },
    {
      key: "pending",
      row: [plain(`Pairing requests (${pending.length})`)],
      children: pending.map((p) => ({
        key: `pair|${p.code}`,
        row: [{ kind: "accent", text: p.code }, plain(`  ${p.name ? `${p.name} · ` : ""}${p.user}`)],
        aside: [{ kind: "elapsed", since: p.at }, muted(" ago")],
      })),
    },
  ]
  const orphanApprovers = config.approvers.filter((u) => !config.allowFrom.includes(u))
  if (orphanApprovers.length)
    items.push({
      key: "approvers",
      row: [plain(`Approvers not on the allowlist (${orphanApprovers.length})`)],
      children: orphanApprovers.map((u) => ({ key: `user|${u}`, row: [plain(u)] })),
    })
  return {
    type: "column",
    children: [
      { node: { type: "tree", id: "access", items, expanded: "all" } },
      {
        node: hint(
          "a add · d remove · p toggle approver · o owner claim code · on a request: y approve · p approve as approver · n deny",
        ),
        size: 2,
      },
    ],
  }
}

const LEVEL_TONE = { info: "muted", debug: "dim", warn: "warning", error: "error" } as const

export function logLines(entries: LogEntry[], warnOnly: boolean): ViewLine[] {
  const shown = warnOnly ? entries.filter((e) => e.level === "warn" || e.level === "error") : entries
  if (!shown.length)
    return [{ kind: "muted", text: warnOnly ? "No warnings or errors." : "No log lines yet." }]
  return shown.map((e) => ({
    kind: "segments",
    parts: [
      muted(new Date(e.at).toTimeString().slice(0, 8)),
      plain(" "),
      { kind: LEVEL_TONE[e.level], text: e.level.padEnd(5) },
      plain(` ${e.text}`),
    ],
  }))
}

function logsTab(data: ManageData): UiNode {
  return {
    type: "column",
    children: [
      { node: { type: "text", id: "logs", lines: logLines(data.logs, data.warnOnly), follow: true } },
      {
        node: hint(
          `f ${data.warnOnly ? "show everything" : "only warnings and errors"} · l the whole hub log`,
        ),
        size: 1,
      },
    ],
  }
}

function bannerLine(data: ManageData, now: number): ViewLine | undefined {
  const b = data.banner
  if (!b) return undefined
  if (b.kind === "claim")
    return {
      kind: "segments",
      parts: [
        plain("DM the bot this code to become its owner: "),
        { kind: "accent", text: b.code },
        muted(` (expires in ${Math.max(0, Math.ceil((b.expiresAt - now) / 60_000))} min)`),
      ],
    }
  if (b.kind === "claimed") return { kind: "success", text: `✓ You are the owner (${b.name ?? b.owner})` }
  return { kind: "warning", text: "Start the hub (s) to pair your account" }
}

function pageUi(page: ManagePage, ctx: Pick<UiContext, "renderReply">): UiNode {
  if (page.kind === "logs")
    return { type: "text", id: "page", lines: logLines(page.entries, false), follow: true }
  if (page.error) return { type: "text", lines: [{ kind: "warning", text: page.error, wrap: true }] }
  const lines: ViewLine[] = []
  for (const e of page.entries) {
    if (e.kind === "user")
      lines.push({ kind: "user-message", text: e.text, ...(e.from ? { note: e.from } : {}) })
    else if (e.kind === "assistant")
      lines.push(...(ctx.renderReply?.(e.text) ?? [{ kind: "text", text: e.text, wrap: true }]))
    else if (e.kind === "tool")
      lines.push({
        kind: "segments",
        parts: [
          { kind: e.state === "error" ? "error" : e.state === "running" ? "accent" : "success", text: "● " },
          plain(e.tool ?? "tool"),
          muted(e.text ? ` ${e.text}` : ""),
        ],
      })
    else if (e.kind === "approval") lines.push({ kind: "warning", text: e.text, wrap: true })
    else if (e.kind === "error") lines.push({ kind: "error", text: e.text, wrap: true })
    else lines.push({ kind: "muted", text: e.text, wrap: true })
  }
  if (!lines.length) lines.push({ kind: "muted", text: "Nothing recorded for this thread yet." })
  const queued = page.queued?.length ?? 0
  if (queued)
    lines.push({
      kind: "warning",
      text: `Queued: ${queued === 1 ? "your message waits" : `${queued} messages wait`} for a free session; no need to send again.`,
      wrap: true,
    })
  return { type: "text", id: "page", lines, follow: true }
}

/** The whole screen for the current data; pure (tests build it for every tab). */
export function manageViewUi(
  data: ManageData,
  ctx: Pick<UiContext, "now" | "renderReply" | "requestRefresh"> & {
    width?: number
    page?: { data?: unknown }
  },
): UiNode {
  const page = ctx.page?.data as ManagePage | undefined
  if (page) return pageUi(page, ctx)
  const tabs: UiNode = {
    type: "tabs",
    id: "tabs",
    style: "divided",
    tabs: TABS.map((t) => ({
      key: t.key,
      label:
        t.key === "access" && data.snap.pending.length
          ? `Access (${data.snap.pending.length})`
          : t.key === "threads" && data.snap.threads.length
            ? `Threads (${data.snap.threads.length})`
            : t.label,
      body:
        t.key === "overview"
          ? overviewTab(data, ctx.width)
          : t.key === "threads"
            ? threadsTab(data)
            : t.key === "response"
              ? responseTab(data)
              : t.key === "access"
                ? accessTab(data)
                : logsTab(data),
    })),
  }
  const children: { node: UiNode; size?: number }[] = []
  const banner = bannerLine(data, ctx.now)
  if (banner) {
    if (data.banner?.kind === "claim") ctx.requestRefresh?.(30_000)
    children.push({
      node: { type: "box", tone: "accent", child: padded({ type: "text", lines: [banner] }) },
      size: 3,
    })
  }
  children.push({ node: tabs })
  const footer = data.busy
    ? ({ kind: "segments", parts: [{ kind: "spinner" }, plain(` ${data.busy}`)] } satisfies ViewLine)
    : data.notice
      ? ({ kind: data.notice.tone, text: data.notice.text } satisfies ViewLine)
      : undefined
  if (footer) children.push({ node: { type: "text", lines: [footer] }, size: 1 })
  return { type: "column", children }
}

// ---------- behaviour ----------

const POLL_STOPPED_MS = 3000
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })

async function refresh(data: ManageData): Promise<void> {
  try {
    data.snap = await data.control.snapshot()
    if (data.banner?.kind === "start" && data.snap.running) data.banner = undefined
  } catch (error) {
    data.notice = { text: errorMessage(error), tone: "error" }
  }
  data.view?.requestRender()
}

/** Applies one hub event to the view data; returns whether a fresh snapshot is worth fetching. */
export function applyEvent(data: ManageData, event: HubEvent): boolean {
  switch (event.type) {
    case "log":
      // Watching starts at the ring's oldest event, which repeats lines already read from hub.log:
      // each of those lines absorbs one matching event.
      if (data.replay) {
        const i = data.replay.findIndex((l) => l.text === event.text && Math.abs(l.at - event.at) <= 1000)
        if (i >= 0) {
          data.replay.splice(i, 1)
          return false
        }
      }
      data.logs.push({ at: event.at, level: event.level, text: event.text })
      if (data.logs.length > 200) data.logs.splice(0, data.logs.length - 200)
      return false
    case "status":
      data.snap = { ...data.snap, status: event.status, running: event.status.state !== "stopping" }
      return false
    case "claimed":
      data.banner = { kind: "claimed", owner: event.owner, ...(event.name ? { name: event.name } : {}) }
      data.onAccess?.()
      return true
    case "pair.request":
      data.onAccess?.()
      return true
    default:
      return true
  }
}

async function watchLoop(data: ManageData, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    if (!data.snap.running) {
      await sleep(POLL_STOPPED_MS, signal)
      if (!signal.aborted) await refresh(data)
      continue
    }
    try {
      const result = await data.control.watch(data.cursor, signal)
      if (signal.aborted) return
      if ("reset" in result) {
        data.cursor = result.cursor
        await refresh(data)
        continue
      }
      data.cursor = result.cursor
      let stale = false
      for (const event of result.events) stale = applyEvent(data, event) || stale
      if (stale) await refresh(data)
      else data.view?.requestRender()
    } catch {
      if (signal.aborted) return
      await sleep(1500, signal)
      await refresh(data)
    }
  }
}

async function run(data: ManageData, label: string, fn: () => Promise<string | undefined>): Promise<void> {
  data.busy = label
  data.notice = undefined
  data.view?.requestRender()
  try {
    const done = await fn()
    data.notice = done ? { text: done, tone: "success" } : undefined
  } catch (error) {
    const message = errorMessage(error)
    data.notice = {
      text: /changed elsewhere|conflict/i.test(message)
        ? "The config was changed elsewhere; refreshed."
        : message,
      tone: /changed elsewhere|conflict/i.test(message) ? "warning" : "error",
    }
  } finally {
    data.busy = undefined
  }
  await refresh(data)
}

function policyFor(preset: string): ResponsePolicy | undefined {
  return preset in POLICY_PRESETS ? { ...POLICY_PRESETS[preset as PolicyPreset] } : undefined
}

async function choosePolicy(data: ManageData, key: string, view: UiControl): Promise<void> {
  const [, scope, preset] = key.split("|") as [string, string, string]
  if (preset === "respond-all") {
    const sure = await view.confirm(
      scope === "dm"
        ? "Let anyone who DMs the bot start a session?"
        : "Let anyone in the group start a session with every message?",
      { yes: "switches to it", no: "keeps the current policy" },
    )
    if (!sure) return
  }
  await run(data, "Saving…", async () => {
    await data.control.updateConfig((c) => {
      const policy = policyFor(preset)
      if (scope === "dm" && policy) c.defaults.dm = policy
      else if (scope === "group" && policy) c.defaults.group = policy
      else if (scope.startsWith("chat:")) {
        const chat = scope.slice(5)
        const current = { ...(c.chats[chat] ?? {}) }
        if (policy) current.policy = policy
        else delete current.policy
        const name = chatKeys(data.snap).find((x) => x.key === chat)?.name
        if (name && name !== chat) current.name = name
        if (Object.keys(current).length === 0 || (Object.keys(current).length === 1 && current.name))
          delete c.chats[chat]
        else c.chats[chat] = current
      }
    })
    return "Saved."
  })
}

async function setChatCwd(data: ManageData, chat: string, dir: string | undefined): Promise<void> {
  if (dir !== undefined && !isDirectory(dir)) {
    data.notice = { text: `Not an existing absolute directory: ${dir}`, tone: "error" }
    data.view?.requestRender()
    return
  }
  await run(data, "Saving…", async () => {
    await data.control.updateConfig((c) => {
      const current = { ...(c.chats[chat] ?? {}) }
      if (dir) current.cwd = dir
      else delete current.cwd
      const name = chatKeys(data.snap).find((x) => x.key === chat)?.name
      if (name && name !== chat) current.name = name
      c.chats[chat] = current
    })
    return dir ? `Chat sessions in this group run in ${dir}.` : "This group uses the default workspace."
  })
}

function selectedThread(data: ManageData): HubThreadInfo | undefined {
  const key = data.selected.threads
  return data.snap.threads.find((t) => t.thread === key)
}

const TAIL_POLL_MS = 2000

/** Re-reads a thread page's activity; redraws only when it changed. */
export async function reloadTail(
  data: ManageData,
  page: Extract<ManagePage, { kind: "tail" }>,
): Promise<void> {
  if (!data.snap.running || page.error) return
  try {
    const entries = await data.control.tail(page.thread)
    const last = (list: HubTailEntry[]) => list.at(-1)
    if (entries.length === page.entries.length && last(entries)?.at === last(page.entries)?.at) return
    const since = last(page.entries)?.at ?? Number.NEGATIVE_INFINITY
    for (const e of entries) {
      if (!page.queued?.length || e.at <= since) continue
      // The session took a queued text (its tail entry), or a queued send failed.
      const i =
        e.kind === "user"
          ? page.queued.indexOf(e.text.replace(/^Local terminal: /, ""))
          : e.kind === "error"
            ? 0
            : -1
      if (i >= 0) page.queued.splice(i, 1)
    }
    page.entries = entries
    data.view?.requestRender()
  } catch {}
}

function stopTailPolling(data: ManageData): void {
  if (data.tailTimer) clearInterval(data.tailTimer)
  data.tailTimer = undefined
}

/**
 * What the input below a thread page does (API 0.1.74 ViewControl.setInput): text goes to the
 * thread's Amira session through the hub, as the owner at this terminal. It is not posted in the
 * chat; the session's reply streams to the chat as usual.
 */
export function threadInput(data: ManageData, page: Extract<ManagePage, { kind: "tail" }>): ViewInput {
  const name = page.title.length > 40 ? `${page.title.slice(0, 39)}…` : page.title
  return {
    placeholder: "Message this thread's session (not posted in the chat)",
    hint: `thread ${name}`,
    async submit(text) {
      const { queued } = await data.control.send(page.thread, text)
      if (queued) {
        page.queued = [...(page.queued ?? []), text]
        data.view?.requestRender()
      }
      await reloadTail(data, page)
    },
  }
}

async function openTail(data: ManageData, thread: HubThreadInfo, view: UiControl): Promise<void> {
  const title = thread.title ?? thread.chatName ?? "Thread"
  try {
    const entries = data.snap.running ? await data.control.tail(thread.thread) : []
    // Closed while the hub answered: no page, and no poll that nothing would stop.
    if (!data.view) return
    const page = {
      kind: "tail",
      thread: thread.thread,
      title,
      entries,
      ...(data.snap.running
        ? {}
        : { error: "The hub is stopped; recent activity is kept only while it runs." }),
    } satisfies ManagePage
    view.pushPage({ title, data: page })
    data.page = page
    if (!data.snap.running) return
    // Older hosts (API < 0.1.74) have no setInput: the page stays read-only there.
    view.setInput?.(threadInput(data, page))
    stopTailPolling(data)
    data.tailTimer = setInterval(() => {
      if (data.page !== page) stopTailPolling(data)
      else void reloadTail(data, page)
    }, TAIL_POLL_MS)
    data.tailTimer.unref?.()
  } catch (error) {
    if (!data.view) return
    view.pushPage({
      title,
      data: { kind: "tail", thread: thread.thread, title, entries: [], error: errorMessage(error) },
    })
  }
}

async function onKey(data: ManageData, key: string, view: UiControl): Promise<void> {
  const tab = data.tab
  if (tab === "overview" || key === "l") {
    switch (key) {
      case "s":
        if (data.snap.running) data.notice = { text: "The hub is already running.", tone: "muted" }
        else
          return run(data, "Starting the hub…", async () => {
            await data.control.start()
            if (!data.snap.config?.owner) {
              const claim = await data.control.createClaim().catch(() => undefined)
              if (claim) data.banner = { kind: "claim", code: claim.code, expiresAt: claim.expiresAt }
            }
            return "Hub started."
          })
        break
      case "x":
        if (!data.snap.running) data.notice = { text: "The hub is not running.", tone: "muted" }
        else if (
          await view.confirm("Stop the hub? Chat sessions end.", { yes: "stops it", no: "keeps it running" })
        )
          return run(data, "Stopping the hub…", async () => {
            await data.control.stop()
            return "Hub stopped."
          })
        break
      case "r":
        if (await view.confirm("Restart the hub? Running turns are aborted.", { yes: "restarts it" }))
          return run(data, "Restarting the hub…", async () => {
            await data.control.restart()
            return "Hub restarted."
          })
        break
      case "t":
        return run(data, "Testing the connection…", async () => {
          const result = await data.control.test()
          if (!result.ok)
            throw new Error(
              `${result.message ?? "Connection failed"}${result.consoleUrl ? ` (${result.consoleUrl})` : ""}`,
            )
          return `✓ Bot “${result.bot?.name ?? result.bot?.openId ?? "?"}” is reachable.`
        })
      case "l":
        view.pushPage({
          title: "Hub log",
          data: { kind: "logs", entries: data.control.logTail(200) } satisfies ManagePage,
        })
        return
      case "u":
        view.close()
        data.onResetup?.()
        return
    }
    view.requestRender()
    return
  }
  if (tab === "threads") {
    const thread = selectedThread(data)
    if (!thread) return
    if (!data.snap.running) {
      data.notice = { text: "Start the hub (Overview, s) to manage threads.", tone: "warning" }
      view.requestRender()
      return
    }
    if (key === "x" && (await view.confirm("Stop the current turn in this thread?", { yes: "stops it" })))
      return run(data, "Stopping the turn…", async () => {
        await data.control.threadOp("stop", thread.thread)
        return "Turn stopped."
      })
    if (key === "r")
      return run(data, "Releasing…", async () => {
        await data.control.threadOp("release", thread.thread)
        return "Process released; the next message resumes the session."
      })
    if (
      key === "n" &&
      (await view.confirm("Start a new session for this thread? The old one stays in history.", {
        yes: "starts fresh",
      }))
    )
      return run(data, "Resetting…", async () => {
        await data.control.threadOp("reset", thread.thread)
        return "The next message starts a new session."
      })
    if (key === "m")
      return run(data, thread.muted ? "Unmuting…" : "Muting…", async () => {
        await data.control.mute(thread.thread, !thread.muted)
        return thread.muted ? "Unmuted." : "Muted: messages are recorded, not answered."
      })
    return
  }
  if (tab === "response") {
    const sel = data.selected.response ?? ""
    const chat = sel.startsWith("chat|")
      ? sel.slice(5)
      : sel.startsWith("pol|chat:")
        ? sel.split("|")[1]!.slice(5)
        : undefined
    if (key === "c" || key === ".") {
      if (!chat) {
        data.notice = { text: "Select a group under Per-group overrides first.", tone: "muted" }
        view.requestRender()
        return
      }
      if (key === ".") return setChatCwd(data, chat, data.cwd)
      const current = data.snap.config?.chats[chat]?.cwd ?? data.snap.config?.defaults.cwd ?? data.cwd
      const dir = await view.prompt("Workspace for this group (absolute path; empty = default)", {
        initial: current,
      })
      if (dir === undefined) return
      return setChatCwd(data, chat, dir.trim() || undefined)
    }
    return
  }
  if (tab === "access") {
    const sel = data.selected.access ?? ""
    if (key === "a") {
      const user = await view.prompt("Platform user id, e.g. lark:ou_…")
      if (!user) return
      if (!/^[a-z][a-z0-9-]*:\S+$/.test(user)) {
        data.notice = { text: "A user id looks like lark:ou_xxx", tone: "error" }
        view.requestRender()
        return
      }
      return run(data, "Saving…", async () => {
        await data.control.updateConfig((c) => {
          if (!c.allowFrom.includes(user)) c.allowFrom.push(user)
        })
        return `Allowed ${user}.`
      })
    }
    if (key === "o")
      return run(data, "Creating a claim code…", async () => {
        if (!data.snap.running) {
          data.banner = { kind: "start" }
          throw new Error("Start the hub (Overview, s) to create a claim code.")
        }
        const claim = await data.control.createClaim()
        data.banner = { kind: "claim", code: claim.code, expiresAt: claim.expiresAt }
        return undefined
      })
    if (sel.startsWith("user|")) {
      const user = sel.slice(5)
      if (
        key === "d" &&
        (await view.confirm(`Remove ${user} from the allowlist and approvers?`, { yes: "removes" }))
      )
        return run(data, "Saving…", async () => {
          await data.control.updateConfig((c) => {
            c.allowFrom = c.allowFrom.filter((u) => u !== user)
            c.approvers = c.approvers.filter((u) => u !== user)
            if (c.owner === user) delete c.owner
          })
          return `Removed ${user}.`
        })
      if (key === "p")
        return run(data, "Saving…", async () => {
          let now = false
          await data.control.updateConfig((c) => {
            now = !c.approvers.includes(user)
            c.approvers = now ? [...c.approvers, user] : c.approvers.filter((u) => u !== user)
          })
          return now ? `${user} can approve tool calls.` : `${user} can no longer approve.`
        })
    }
    if (sel.startsWith("pair|")) {
      const code = sel.slice(5)
      if (key === "y" || key === "p")
        return run(data, "Approving…", async () => {
          const r = await data.control.approvePair(code, key === "p")
          return `Approved ${r.name ?? r.user}${key === "p" ? " as approver" : ""}.`
        })
      if (key === "n")
        return run(data, "Denying…", async () => {
          const r = await data.control.denyPair(code)
          return `Denied ${r.name ?? r.user}.`
        })
    }
    return
  }
  if (tab === "logs" && key === "f") {
    data.warnOnly = !data.warnOnly
    view.requestRender()
  }
}

// Lowercase only: the host matches a view key by key name, so Shift+S arrives as "s" and an
// uppercase key could never fire.
const KEYS = ["s", "t", "l", "u", "x", "r", "n", "m", "c", ".", "a", "d", "p", "o", "y", "f"]

export function createManageView(): ViewDefinition<ManageData> {
  return {
    kind: MANAGE_VIEW,
    title: (data) => `Connector · ${platformLabel(data.snap)}`,
    titleAside: (data) => (data.snap.running ? "hub running" : "hub stopped"),
    // Tab moves between the tab bar and the tab's tree. The input is hidden under these pages
    // except a thread page, which claims it for that thread's session (threadInput).
    needsTab: true,
    follow: false,
    // Each tab lists its own keys in a hint line; empty labels keep the footer short.
    keys: KEYS.map((key) => ({ key, label: "" })),
    onOpen(data, view) {
      data.view = view
      data.logs = data.logs.length ? data.logs : data.control.logTail(200)
      data.replay = [...data.logs]
      view.setState({ activeTabs: { tabs: data.tab } })
      const controller = new AbortController()
      data.watchAbort = controller
      void refresh(data).then(() => watchLoop(data, controller.signal))
    },
    onClose(data) {
      data.watchAbort?.abort()
      stopTailPolling(data)
      data.page = undefined
      data.view = undefined
    },
    scrollKey: (data) => data.tab,
    ui: (data, ctx) => {
      data.page = ctx.page?.data as ManagePage | undefined
      return manageViewUi(data, ctx)
    },
    onEvent(event: UiEvent, data, view) {
      if (event.type === "tab" && event.id === "tabs") {
        data.tab = event.key as ManageTab
        data.notice = undefined
        return
      }
      if (
        event.type === "select" &&
        (event.id === "threads" || event.id === "response" || event.id === "access")
      ) {
        data.selected[event.id] = event.key
        return
      }
      if (event.type === "activate") {
        if (event.id === "threads") {
          data.selected.threads = event.key
          const thread = data.snap.threads.find((t) => t.thread === event.key)
          if (thread) void openTail(data, thread, view)
          return
        }
        if (event.id === "response") {
          data.selected.response = event.key
          if (event.key.startsWith("pol|")) void choosePolicy(data, event.key, view)
          else if (event.key.startsWith("exp|")) {
            const value = event.key.slice(4) as ConnectorConfig["defaults"]["exposure"]
            void run(data, "Saving…", async () => {
              await data.control.updateConfig((c) => {
                c.defaults.exposure = value
              })
              return "Saved."
            })
          }
          return
        }
        if (event.id === "access") data.selected.access = event.key
        return
      }
      // The tabs' keys act on the root page only: on a pushed page (a thread with its input,
      // the hub log) a letter is never a thread or hub action.
      if (event.type === "key" && !data.page) void onKey(data, String(event.key), view)
    },
  }
}
