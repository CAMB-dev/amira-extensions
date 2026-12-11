import { expect, test } from "bun:test"
import type { UiNode } from "@amira/api"
import type { HubThreadInfo } from "../../src/hub/results.ts"
import {
  applyEvent,
  chatKeys,
  createManageView,
  logLines,
  type ManageData,
  type ManagePage,
  manageViewUi,
  reloadTail,
  threadTree,
} from "../../src/ui/manage-view.ts"
import { statusView } from "../../src/ui/status-item.ts"
import { config, FakeControl, FakeView, findNode, snapshot, status, textOf, tick } from "./helpers.ts"

const THREADS: HubThreadInfo[] = [
  {
    thread: "lark:cli_x:oc_g1:om_1",
    chat: "lark:cli_x:oc_g1",
    chatName: "Project",
    chatType: "group",
    title: "Clean the build",
    state: "working",
    cwd: "/repo",
    lastActiveAt: 5,
  },
  {
    thread: "lark:cli_x:oc_g1:om_2",
    chat: "lark:cli_x:oc_g1",
    chatName: "Project",
    chatType: "group",
    title: "Why is CI red",
    state: "blocked",
    cwd: "/repo",
    lastActiveAt: 9,
  },
  {
    thread: "lark:cli_x:oc_dm:dm",
    chat: "lark:cli_x:oc_dm",
    chatType: "dm",
    state: "released",
    cwd: "/repo",
    lastActiveAt: 1,
  },
]

function data(over: Partial<ManageData> = {}): ManageData {
  const control = new FakeControl()
  return {
    snap: snapshot({ threads: THREADS }),
    tab: "overview",
    selected: {},
    logs: [],
    warnOnly: false,
    cwd: process.cwd(),
    control,
    cursor: 0,
    ...over,
  }
}

const ctx = { now: 10_000, requestRefresh: () => {} }
const tab = (node: UiNode, key: string) => {
  const tabs = findNode(node, (n) => n.type === "tabs")
  return tabs?.type === "tabs" ? tabs.tabs.find((t) => t.key === key) : undefined
}

test("five divided tabs; counts in the labels", () => {
  const node = manageViewUi(
    data({ snap: snapshot({ threads: THREADS, pending: [{ code: "1", user: "lark:ou_a", at: 0 }] }) }),
    ctx,
  )
  const tabs = findNode(node, (n) => n.type === "tabs")
  expect(tabs?.type === "tabs" && tabs.style).toBe("divided")
  expect(tabs?.type === "tabs" && tabs.tabs.map((t) => t.label)).toEqual([
    "Overview",
    "Threads (3)",
    "Response",
    "Access (1)",
    "Logs",
  ])
})

test("overview: running hub card, connection table and sessions; stopped hub says how to start", () => {
  const running = textOf(tab(manageViewUi(data(), ctx), "overview"))
  expect(running).toContain("running")
  expect(running).toContain("PID 4242")
  expect(running).toContain("Amira")
  expect(running).toContain("connected")
  expect(running).toContain("2 active · 1 busy · 0 queued")
  expect(running).toContain("s start · x stop · r restart")
  const stopped = textOf(
    tab(manageViewUi(data({ snap: snapshot({ running: false, status: undefined }) }), ctx), "overview"),
  )
  expect(stopped).toContain("stopped")
  expect(stopped).toContain("Press s to start it")
  expect(stopped).toContain("offline")
  const failed = textOf(
    tab(
      manageViewUi(
        data({ snap: snapshot({ status: status({ state: "auth_failed", lastError: "bad secret" }) }) }),
        ctx,
      ),
      "overview",
    ),
  )
  expect(failed).toContain("auth failed")
  expect(failed).toContain("bad secret")
})

test("threads: grouped by chat, newest first, with state badges", () => {
  const tree = threadTree(THREADS)
  expect(tree.map((i) => i.key)).toEqual(["chat|lark:cli_x:oc_g1", "chat|lark:cli_x:oc_dm"])
  expect(tree[0]!.children!.map((i) => i.key)).toEqual(["lark:cli_x:oc_g1:om_2", "lark:cli_x:oc_g1:om_1"])
  expect(tree[0]!.children![0]!.row[0]).toMatchObject({ kind: "badge", state: "paused", label: "blocked" })
  expect(textOf(tree[1])).toContain("Direct message")
  const empty = textOf(tab(manageViewUi(data({ snap: snapshot() }), ctx), "threads"))
  expect(empty).toContain("No chat threads yet")
})

test("response: radio rows reflect the config; groups seen in threads are offered for overrides", () => {
  const d = data()
  d.snap.config = config((c) => {
    c.chats["lark:cli_x:oc_g1"] = {
      name: "Project",
      policy: { mode: "record", who: "allowlist", trigger: "mention" },
    }
  })
  const response = tab(manageViewUi(d, ctx), "response")
  const tree = findNode(response?.body, (n) => n.type === "tree")
  expect(tree?.type).toBe("tree")
  if (tree?.type !== "tree") return
  const group = tree.items.find((i) => i.key === "group")!
  const on = group.children!.find((c) => c.node?.[0] && "text" in c.node[0] && c.node[0].text.startsWith("◉"))
  expect(on?.key).toBe("pol|group|mention-only")
  const chats = tree.items.find((i) => i.key === "chats")!
  expect(chats.children!.map((c) => c.key)).toEqual(["chat|lark:cli_x:oc_g1"])
  expect(textOf(chats.children![0]!.aside)).toContain("Record only")
  expect(chatKeys(d.snap)).toEqual([{ key: "lark:cli_x:oc_g1", name: "Project" }])
})

test("access: owner, allowlist with chips, pairing requests", () => {
  const d = data()
  d.snap.config = config((c) => {
    c.owner = "lark:ou_me"
    c.allowFrom = ["lark:ou_me", "lark:ou_bob"]
    c.approvers = ["lark:ou_me"]
  })
  d.snap.pending = [{ code: "123456", user: "lark:ou_eve", name: "Eve", at: 9_000 }]
  const text = textOf(tab(manageViewUi(d, ctx), "access"))
  expect(text).toContain("Owner")
  expect(text).toContain("lark:ou_me")
  expect(text).toContain("approver")
  expect(text).toContain("Allowlist (2)")
  expect(text).toContain("Pairing requests (1)")
  expect(text).toContain("123456")
  expect(text).toContain("Eve")
})

test("logs: level tones and the warn/error filter", () => {
  const logs = [
    { at: 0, level: "info" as const, text: "hub: started" },
    { at: 0, level: "error" as const, text: "lark: auth failed" },
  ]
  expect(logLines(logs, false)).toHaveLength(2)
  expect(logLines(logs, true)).toHaveLength(1)
  expect(textOf(logLines([], true))).toContain("No warnings or errors")
})

test("banner: claim code, then owner after the claimed event", () => {
  let access = 0
  const d = data({
    banner: { kind: "claim", code: "4821-68", expiresAt: 10_000 + 59 * 60_000 },
    onAccess: () => access++,
  })
  const banner = textOf(manageViewUi(d, ctx))
  expect(banner).toContain("DM the bot this code to become its owner:")
  expect(banner).toContain("4821-68")
  expect(banner).toContain("(expires in 59 min)")
  expect(applyEvent(d, { seq: 1, at: 1, type: "claimed", owner: "lark:ou_me", name: "Zhang San" })).toBe(true)
  expect(textOf(manageViewUi(d, ctx))).toContain("✓ You are the owner (Zhang San)")
  // The status poller notifies; the manager only asks it to look now.
  expect(access).toBe(1)
  expect(applyEvent(d, { seq: 2, at: 2, type: "log", level: "warn", text: "x" })).toBe(false)
  expect(d.logs).toHaveLength(1)
})

test("pages: the hub log and a thread's recent activity", () => {
  const log = manageViewUi(data(), {
    ...ctx,
    page: { data: { kind: "logs", entries: [{ at: 0, level: "info", text: "hi" }] } },
  })
  expect(textOf(log)).toContain("hi")
  const tail = manageViewUi(data(), {
    ...ctx,
    renderReply: (t) => [{ kind: "text", text: `md:${t}` }],
    page: {
      data: {
        kind: "tail",
        thread: "t",
        title: "x",
        entries: [
          { at: 0, kind: "user", text: "clean build", from: "Zhang San" },
          { at: 1, kind: "tool", tool: "bash", text: "rm -rf build", state: "done" },
          { at: 2, kind: "assistant", text: "Done" },
        ],
      },
    },
  })
  const text = textOf(tail)
  expect(text).toContain("clean build")
  expect(text).toContain("bash")
  expect(text).toContain("md:Done")
})

test("keys: stop asks first, test reports, Access approves the selected request, Response saves a policy", async () => {
  const view = createManageView()
  const d = data()
  const control = d.control as FakeControl
  const v = new FakeView()
  d.view = v
  view.onEvent?.({ type: "key", key: "x" }, d, v)
  await tick(5)
  expect(v.confirms[0]).toContain("Stop the hub?")
  expect(control.calls).not.toContain("stop")
  v.answers.confirm = true
  view.onEvent?.({ type: "key", key: "x" }, d, v)
  await tick(5)
  expect(control.calls).toContain("stop")

  view.onEvent?.({ type: "key", key: "t" }, d, v)
  await tick(5)
  expect(d.notice?.text).toContain("Amira")

  view.onEvent?.({ type: "tab", id: "tabs", key: "access" }, d, v)
  view.onEvent?.({ type: "select", id: "access", key: "pair|123456" }, d, v)
  view.onEvent?.({ type: "key", key: "p" }, d, v)
  await tick(5)
  expect(control.calls).toContain("approve 123456 true")
  expect(d.notice?.text).toBe("Approved Bob as approver.")

  view.onEvent?.({ type: "tab", id: "tabs", key: "response" }, d, v)
  view.onEvent?.({ type: "activate", id: "response", key: "pol|group|mention-only" }, d, v)
  await tick(5)
  expect(control.configState.defaults.group).toEqual({ mode: "respond", who: "all", trigger: "mention" })
  v.answers.confirm = false
  view.onEvent?.({ type: "activate", id: "response", key: "pol|group|respond-all" }, d, v)
  await tick(5)
  expect(v.confirms.at(-1)).toContain("Let anyone in the group")
  expect(control.configState.defaults.group.who).toBe("all")
  expect(control.configState.defaults.group.trigger).toBe("mention")
})

test("threads keys need a running hub and a selection; Enter opens recent activity", async () => {
  const view = createManageView()
  const d = data()
  const control = d.control as FakeControl
  control.snap = snapshot({ threads: THREADS })
  const v = new FakeView()
  d.view = v
  view.onEvent?.({ type: "tab", id: "tabs", key: "threads" }, d, v)
  view.onEvent?.({ type: "select", id: "threads", key: THREADS[0]!.thread }, d, v)
  view.onEvent?.({ type: "key", key: "r" }, d, v)
  await tick(5)
  expect(control.calls).toContain(`release ${THREADS[0]!.thread}`)
  view.onEvent?.({ type: "activate", id: "threads", key: THREADS[0]!.thread }, d, v)
  await tick(5)
  expect(v.pages[0]?.title).toBe("Clean the build")
  // Back at the root (the host's render clears the page).
  v.popPage()
  d.page = undefined
  d.snap = snapshot({ running: false, status: undefined, threads: THREADS })
  view.onEvent?.({ type: "key", key: "x" }, d, v)
  await tick(5)
  expect(d.notice?.text).toContain("Start the hub")
})

test("a thread page claims the input for that thread; other pages and a stopped hub leave it hidden", async () => {
  const view = createManageView()
  const d = data()
  const control = d.control as FakeControl
  control.snap = snapshot({ threads: THREADS })
  const v = new FakeView()
  d.view = v
  // The tab pages never claim the input, so the host hides it under them.
  for (const key of ["overview", "threads", "response", "access", "logs"]) {
    view.onEvent?.({ type: "tab", id: "tabs", key }, d, v)
    expect(v.input).toBeUndefined()
  }
  view.onEvent?.({ type: "key", key: "l" }, d, v)
  expect(v.pages.at(-1)?.title).toBe("Hub log")
  expect(v.input).toBeUndefined()
  v.popPage()

  view.onEvent?.({ type: "activate", id: "threads", key: THREADS[0]!.thread }, d, v)
  await tick(5)
  const input = v.input!
  expect(input.placeholder).toBe("Message this thread's session (not posted in the chat)")
  expect(input.hint).toBe("thread Clean the build")
  expect(input.history).toBeUndefined()
  expect(input.completions).toBeUndefined()
  const page = v.pages.at(-1)!.data as { entries: unknown[] }
  await input.submit("run the tests")
  expect(control.calls).toContain(`send ${THREADS[0]!.thread} run the tests`)
  // The page reloads its activity, so the sent text shows at once.
  expect(textOf(manageViewUi(d, { now: 0, page: { data: page } }))).toContain("Local terminal: run the tests")

  // A failed send rejects, so the host reports it and puts the text back.
  control.sendError = new Error("This thread is muted; unmute it (m) first")
  await expect(input.submit("again")).rejects.toThrow("muted")

  // Back at the root the claim is gone (the host restores the root's: none).
  v.popPage()
  expect(v.input).toBeUndefined()
  view.onClose?.(d)
  expect(d.tailTimer).toBeUndefined()

  // With the hub stopped the page is read-only: no claim.
  const stopped = data({ snap: snapshot({ running: false, status: undefined, threads: THREADS }) })
  const v2 = new FakeView()
  stopped.view = v2
  view.onEvent?.({ type: "activate", id: "threads", key: THREADS[0]!.thread }, stopped, v2)
  await tick(5)
  expect(v2.pages).toHaveLength(1)
  expect(v2.input).toBeUndefined()
})

test("a host without setInput (API before 0.1.74) still opens the thread page", async () => {
  const view = createManageView()
  const d = data()
  const v = new FakeView() as FakeView & { setInput?: unknown }
  Object.defineProperty(v, "setInput", { value: undefined })
  d.view = v
  view.onEvent?.({ type: "activate", id: "threads", key: THREADS[0]!.thread }, d, v)
  await tick(5)
  expect(v.pages[0]?.title).toBe("Clean the build")
  view.onClose?.(d)
})

test("on a thread page the tabs' keys do nothing: a typed letter never releases, mutes or stops", async () => {
  const view = createManageView()
  const d = data()
  const control = d.control as FakeControl
  control.snap = snapshot({ threads: THREADS })
  const v = new FakeView()
  d.view = v
  view.onEvent?.({ type: "tab", id: "tabs", key: "threads" }, d, v)
  view.onEvent?.({ type: "select", id: "threads", key: THREADS[0]!.thread }, d, v)
  view.onEvent?.({ type: "activate", id: "threads", key: THREADS[0]!.thread }, d, v)
  await tick(5)
  expect(v.input).toBeDefined()
  v.answers.confirm = true
  for (const key of ["r", "m", "l", "x", "n", "s", "u"]) view.onEvent?.({ type: "key", key }, d, v)
  await tick(5)
  expect(control.calls).toEqual([])
  expect(v.confirms).toEqual([])
  expect(v.pages).toHaveLength(1)
  expect(v.input).toBeDefined()
  expect(v.closed).toBe(false)
  view.onClose?.(d)
})

test("a manager closed before the thread's activity arrives pushes no page and starts no poll", async () => {
  const view = createManageView()
  const d = data()
  const control = d.control as FakeControl
  control.snap = snapshot({ threads: THREADS })
  const v = new FakeView()
  d.view = v
  const release = control.holdTail()
  view.onEvent?.({ type: "activate", id: "threads", key: THREADS[0]!.thread }, d, v)
  await tick(5)
  view.onClose?.(d)
  release()
  await tick(5)
  expect(v.pages).toHaveLength(0)
  expect(d.tailTimer).toBeUndefined()
  expect(d.page).toBeUndefined()
})

test("a send the hub queued says so on the page until the session takes it", async () => {
  const view = createManageView()
  const d = data()
  const control = d.control as FakeControl
  control.snap = snapshot({ threads: THREADS })
  const v = new FakeView()
  d.view = v
  view.onEvent?.({ type: "activate", id: "threads", key: THREADS[0]!.thread }, d, v)
  await tick(5)
  const page = d.page as Extract<ManagePage, { kind: "tail" }>
  const shown = () => textOf(manageViewUi(d, { now: 0, page: { data: page } }))
  control.sendQueued = true
  await v.input!.submit("first")
  expect(shown()).toContain("Queued: your message waits for a free session; no need to send again.")
  await v.input!.submit("second")
  expect(shown()).toContain("Queued: 2 messages wait")
  control.tailEntries = [...control.tailEntries, { at: 3, kind: "user", text: "Local terminal: first" }]
  await reloadTail(d, page)
  expect(shown()).toContain("Queued: your message waits")
  control.tailEntries = [
    ...control.tailEntries,
    { at: 4, kind: "error", text: "Could not send your message: no amira on PATH" },
  ]
  await reloadTail(d, page)
  expect(shown()).not.toContain("Queued")
  view.onClose?.(d)
})

test("Response c sets a group's workspace through a view prompt; a missing directory is refused", async () => {
  const view = createManageView()
  const d = data()
  const control = d.control as FakeControl
  const v = new FakeView()
  view.onEvent?.({ type: "tab", id: "tabs", key: "response" }, d, v)
  view.onEvent?.({ type: "select", id: "response", key: "chat|lark:cli_x:oc_g1" }, d, v)
  v.answers.prompt = `${process.cwd()}/definitely-missing`
  view.onEvent?.({ type: "key", key: "c" }, d, v)
  await tick(5)
  expect(d.notice?.tone).toBe("error")
  v.answers.prompt = process.cwd()
  view.onEvent?.({ type: "key", key: "c" }, d, v)
  await tick(5)
  expect(control.configState.chats["lark:cli_x:oc_g1"]).toEqual({ cwd: process.cwd(), name: "Project" })
})

test("status item text and tone", () => {
  expect(statusView(undefined).text).toBeUndefined()
  expect(statusView(snapshot({ configured: false })).text).toBeUndefined()
  expect(statusView(snapshot())).toEqual({ text: "Feishu ● 2", tone: "success" })
  expect(statusView(snapshot({ running: false, status: undefined }))).toEqual({
    text: "Feishu ○ stopped",
    tone: "warning",
  })
  expect(statusView(snapshot({ status: status({ state: "auth_failed" }) }))).toMatchObject({ tone: "error" })
  expect(statusView(snapshot({ status: status({ pendingPairs: 1 }) }))).toEqual({
    text: "Feishu ● 2 · 1 pending",
    tone: "warning",
  })
  const lark = snapshot()
  lark.config!.platforms.lark!.brand = "lark"
  expect(statusView(lark).text).toBe("Lark ● 2")
})

test("log events already read from hub.log are not shown twice", () => {
  const read = [{ at: 1000, level: "info" as const, text: "core: message" }]
  const d = data({ logs: [...read], replay: [...read] })
  expect(applyEvent(d, { seq: 1, at: 1001, type: "log", level: "info", text: "core: message" })).toBe(false)
  // A second, real line with the same text in the same second is kept.
  applyEvent(d, { seq: 2, at: 1002, type: "log", level: "info", text: "core: message" })
  expect(d.logs.map((l) => l.text)).toEqual(["core: message", "core: message"])
})
