import { expect, test } from "bun:test"
import type { ExtensionAPI, FormSpec, FormValues, FrontendView, UiApi } from "@amira/api"
import { checkForm } from "@amira/api"
import connectorExtension from "../../src/extension.ts"
import { readConfig, readCredentialsFile } from "../../src/hub/store.ts"
import type { LarkSetupDeps, RegistrationPoll } from "../../src/ui/lark-deps.ts"
import type { QrViewData } from "../../src/ui/qr-view.ts"
import { finishForm, runSetup, type SetupContext } from "../../src/ui/setup.ts"
import { APP_ID, APP_SECRET, sandbox } from "../hub/helpers.ts"
import { FakeControl, FakeView, fakeRenderQr, tick } from "./helpers.ts"

function lark(
  poll: RegistrationPoll = { state: "done", appId: APP_ID, appSecret: APP_SECRET, brand: "feishu" },
) {
  const seen: string[] = []
  const deps: LarkSetupDeps = {
    async beginRegistration(opts) {
      seen.push(`begin collect=${opts.collectGroupMessages}`)
      return {
        deviceCode: "d",
        userCode: "ABCD",
        url: "https://open.feishu.cn/x",
        expiresAt: Date.now() + 1e6,
        intervalMs: 1,
      }
    },
    async waitForRegistration() {
      await tick(5)
      return poll
    },
    async checkLarkApp(creds) {
      seen.push(`check ${creds.appId} ${creds.appSecret === APP_SECRET ? "secret-ok" : "secret-bad"}`)
      return creds.appSecret === APP_SECRET
        ? { ok: true, bot: { openId: "ou_bot", name: "Amira" } }
        : { ok: false, reason: "auth", message: "rejected", consoleUrl: "https://open.feishu.cn/app" }
    },
    renderQr: fakeRenderQr,
  }
  return { deps, seen }
}

/** A scripted UiApi: answers choose by option text and forms through a callback. */
function scriptedUi(choices: string[], onForm: (spec: FormSpec) => Promise<FormValues | undefined>): UiApi {
  return {
    async choose(_title: string, options: string[]) {
      const next = choices.shift()
      return next && options.includes(next) ? { option: next } : undefined
    },
    form: (spec: FormSpec) => onForm(spec),
  } as unknown as UiApi
}

function context(
  h: { home: string; cwd: string },
  ui: UiApi,
  l: LarkSetupDeps,
  over: Partial<SetupContext> = {},
) {
  const views: FrontendView[] = []
  const managed: unknown[] = []
  const printed: string[] = []
  const control = new FakeControl()
  control.snap = { ...control.snap, running: false }
  const c: SetupContext = {
    ui,
    openView: (v) => {
      views.push(v)
      const data = (v as { data: QrViewData }).data
      const view = new FakeView()
      // The host mounts the view: onOpen, and onClose when the view closes itself.
      view.close = () => data.controller?.closed()
      data.controller?.opened(view)
      return true
    },
    print: (t) => printed.push(t),
    home: h.home,
    cwd: h.cwd,
    run: async () => ({
      output: "",
      truncated: false,
      exitCode: 0,
      signalCode: null,
      timedOut: false,
      aborted: false,
      closed: true,
      settled: true,
      contained: true,
    }),
    lark: async () => l,
    control,
    secure: async () => {},
    openManage: (banner) => managed.push(banner),
    qr: { style: "auto", invert: false, dark: true, asciiOnly: false },
    closeDelayMs: 1,
    ...over,
  }
  return { c, views, managed, printed, control }
}

test("QR path: S1 → S2 → S2b → QR view → S4; credentials saved before S4, hub started, claim banner", async () => {
  const h = sandbox()
  try {
    const l = lark()
    let credsAtFinish: unknown
    const ui = scriptedUi(
      ["Feishu", "Scan a QR code to create it (recommended)", "Only messages that @ the bot"],
      async (spec) => {
        credsAtFinish = readCredentialsFile(h.home).lark
        expect(spec.title).toBe("Finish setting up")
        expect(spec.description).toContain("same permission mode and rules as this terminal")
        return { cwd: h.cwd, groupPolicy: "allowlist-mention", exposure: "summary", startNow: true }
      },
    )
    const t = context(h, ui, l.deps)
    expect(await runSetup(t.c)).toBe("done")
    expect(t.views[0]).toMatchObject({ kind: "connector.qr", placement: "fullscreen" })
    expect(l.seen[0]).toBe("begin collect=false")
    expect(credsAtFinish).toEqual({ appId: APP_ID, appSecret: APP_SECRET, brand: "feishu" })
    const config = readConfig(h.home)!
    expect(config.platforms.lark).toMatchObject({
      appId: APP_ID,
      collectGroupMessages: false,
      botName: "Amira",
    })
    expect(JSON.stringify(config)).not.toContain(APP_SECRET)
    expect(t.control.calls).toEqual(["start", "claim"])
    expect(t.managed[0]).toMatchObject({ kind: "claim", code: "4821-68" })
  } finally {
    h.cleanup()
  }
})

test("cancelling the finish form after a scan keeps the new app and says so", async () => {
  const h = sandbox()
  try {
    const ui = scriptedUi(
      ["Lark", "Scan a QR code to create it (recommended)", "Collect all group messages"],
      async () => undefined,
    )
    const t = context(
      h,
      ui,
      lark({ state: "done", appId: APP_ID, appSecret: APP_SECRET, brand: "lark" }).deps,
    )
    expect(await runSetup(t.c)).toBe("cancelled")
    expect(readCredentialsFile(h.home).lark?.brand).toBe("lark")
    expect(t.printed[0]).toContain("app is saved; run /connector to finish")
  } finally {
    h.cleanup()
  }
})

test("an expired code leaves the view open with r for a new code; Esc cancels without saving", async () => {
  const h = sandbox()
  try {
    let data: QrViewData | undefined
    let view: FakeView | undefined
    const ui = scriptedUi(
      ["Feishu", "Scan a QR code to create it (recommended)", "Collect all group messages"],
      async () => undefined,
    )
    const t = context(h, ui, lark({ state: "expired" }).deps, {
      openView: (v) => {
        data = (v as { data: QrViewData }).data
        view = new FakeView()
        data.controller?.opened(view)
        return true
      },
    })
    const running = runSetup(t.c)
    await tick(30)
    expect(data?.phase).toBe("expired")
    data?.controller?.key("v", view!)
    expect(data?.invert).toBe(true)
    data?.controller?.key("a", view!)
    expect(data?.linkOnly).toBe(true)
    data?.controller?.closed() // Esc
    expect(await running).toBe("cancelled")
    expect(readCredentialsFile(h.home).lark).toBeUndefined()
  } finally {
    h.cleanup()
  }
})

test("existing-app path: the card form tests before saving and refuses rejected credentials", async () => {
  const h = sandbox()
  try {
    const l = lark()
    let finish: FormSpec | undefined
    const ui = scriptedUi(["Feishu", "Use an existing app (App ID + App Secret)"], async (spec) => {
      if (spec.title.startsWith("Connect a")) {
        expect(spec.layout).toBe("card")
        expect(spec.fields.find((f) => f.id === "appSecret")?.type).toBe("secret")
        const testAction = spec.fields.find((f) => f.id === "test")
        expect(testAction).toMatchObject({
          type: "action",
          shortcut: "ctrl+t",
          auto: { watch: ["appId", "appSecret"] },
        })
        const signal = new AbortController().signal
        const bad = { brand: "feishu", appId: APP_ID, appSecret: "wrong" }
        expect(await spec.beforeSubmit?.({ values: bad, signal, progress: () => {} })).toMatchObject({
          tone: "error",
        })
        const good = { brand: "feishu", appId: APP_ID, appSecret: APP_SECRET }
        if (testAction?.type === "action")
          expect(await testAction.run({ values: good, signal, progress: () => {} })).toMatchObject({
            tone: "success",
          })
        expect(await spec.beforeSubmit?.({ values: good, signal, progress: () => {} })).toBeUndefined()
        return good
      }
      finish = spec
      return { cwd: h.cwd, groupPolicy: "respond-all", exposure: "full", startNow: false }
    })
    const t = context(h, ui, l.deps)
    expect(await runSetup(t.c)).toBe("done")
    expect(finish?.preview?.({ groupPolicy: "respond-all" })[0]).toContain("Not recommended")
    expect(readCredentialsFile(h.home).lark?.appSecret).toBe(APP_SECRET)
    expect(readConfig(h.home)!.defaults).toMatchObject({
      exposure: "full",
      group: { who: "all", trigger: "any" },
    })
    expect(t.control.calls).toEqual([])
    expect(t.managed[0]).toEqual({ kind: "start" })
  } finally {
    h.cleanup()
  }
})

test("S4 validates the workspace directory; Slack is not offered yet", async () => {
  const h = sandbox()
  try {
    const spec = finishForm(
      { cwd: h.cwd },
      { appId: APP_ID, appSecret: "x", brand: "feishu", check: { ok: true, bot: { openId: "o" } } },
      true,
    )
    expect(checkForm(spec, { cwd: `${h.cwd}/missing` }).errors.cwd).toContain("existing absolute directory")
    expect(checkForm(spec, { cwd: h.cwd }).errors).toEqual({})
    const ui = scriptedUi(["Slack"], async () => undefined)
    const t = context(h, ui, lark().deps)
    expect(await runSetup(t.c)).toBe("cancelled")
    expect(t.printed[0]).toContain("Slack support is coming later")
  } finally {
    h.cleanup()
  }
})

function fakeApi(frontend: string) {
  const registered: string[] = []
  const api = {
    frontend,
    home: "/nonexistent-home",
    cwd: "/",
    settings: {
      declare: () => ({
        get: () => ({ showStatusItem: true, qrStyle: "auto", qrInvert: false }),
        onChange: () => () => {},
      }),
    },
    registerCommand: (c: { name: string }) => registered.push(`command:${c.name}`),
    registerView: (v: { kind: string }) => registered.push(`view:${v.kind}`),
    registerStatusItem: (s: { id: string }) => registered.push(`status:${s.id}`),
    onUnload: (fn: () => void) => registered.push("unload") && fn,
    requestRender: () => {},
    notify: () => {},
    runCommand: async () => ({ output: "", exitCode: 0 }),
  }
  return { api: api as unknown as ExtensionAPI, registered, unload: () => {} }
}

test("guard: nothing in rpc/print or in a hub child; the TUI gets /connector, two views and a status item", () => {
  expect(fakeApi("rpc").registered).toEqual([])
  const rpc = fakeApi("rpc")
  connectorExtension(rpc.api)
  expect(rpc.registered).toEqual([])
  process.env.AMIRA_CONNECTOR_CHILD = "1"
  const child = fakeApi("tui")
  connectorExtension(child.api)
  delete process.env.AMIRA_CONNECTOR_CHILD
  expect(child.registered).toEqual([])
  const tui = fakeApi("tui")
  connectorExtension(tui.api)
  expect(tui.registered).toEqual([
    "unload",
    "status:connector",
    "view:connector.qr",
    "view:connector.manage",
    "command:connector",
  ])
})
