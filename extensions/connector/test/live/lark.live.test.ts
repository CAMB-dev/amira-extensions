// Live checks against a real Feishu / Lark tenant (spec §17.4). Skipped unless the env vars are set:
//
//   FEISHU_APP_ID=cli_…  FEISHU_APP_SECRET=…  [FEISHU_BRAND=feishu|lark]
//   FEISHU_CHAT_ID=oc_…            chat the bot is in (send / thread / stream checks)
//   FEISHU_LIVE_REGISTER=1         also call the registration "begin" step (creates nothing)
//   FEISHU_LIVE_WAIT_S=60          also wait this long for you to message / click in FEISHU_CHAT_ID
//
// Run: bun test test/live
import { afterAll, describe, expect, test } from "bun:test"
import { checkLarkApp } from "../../src/adapters/lark/auth.ts"
import { createLarkAdapter } from "../../src/adapters/lark/index.ts"
import { encodeLarkThread } from "../../src/adapters/lark/refs.ts"
import { beginRegistration } from "../../src/adapters/lark/register.ts"
import type { Inbound } from "../../src/core/types.ts"
import { renderQr } from "../../src/qr/render.ts"

const env = process.env
const appId = env.FEISHU_APP_ID ?? ""
const appSecret = env.FEISHU_APP_SECRET ?? ""
const brand = env.FEISHU_BRAND === "lark" ? "lark" : "feishu"
const chatId = env.FEISHU_CHAT_ID ?? ""
const haveCreds = Boolean(appId && appSecret)
const waitS = Number(env.FEISHU_LIVE_WAIT_S ?? 0)

describe("live: registration begin", () => {
  test.skipIf(!env.FEISHU_LIVE_REGISTER)("begin returns a scannable link (nothing is created)", async () => {
    const s = await beginRegistration({ brand, collectGroupMessages: true })
    expect(s.url).toContain("user_code")
    const r = renderQr(s.url, { width: 200, height: 200, darkBackground: true, ansi: true, asciiOnly: false })
    console.log(`${r.lines.join("\n")}\n${s.url}\nuser code ${s.userCode}, version ${r.version}`)
  })
})

describe.skipIf(!haveCreds)("live: credentials", () => {
  test("tenant token + bot/v3/info", async () => {
    const r = await checkLarkApp({ appId, appSecret, brand })
    if (!r.ok) console.log(r)
    expect(r.ok).toBe(true)
  })
})

describe.skipIf(!haveCreds || !chatId)("live: adapter in FEISHU_CHAT_ID", () => {
  const ac = new AbortController()
  const seen: Inbound[] = []
  const adapter = createLarkAdapter({
    appId,
    appSecret,
    brand,
    log: (l, m) => l !== "debug" && console.log(`[${l}] ${m}`),
  })
  afterAll(() => ac.abort())

  test("connect, post, thread reply, edit, stream", async () => {
    await adapter.start(async (e) => {
      seen.push(e)
      if (e.kind === "action") return { toast: { text: `clicked ${e.actionId}`, tone: "success" } }
      return undefined
    }, ac.signal)
    expect(adapter.health().state).toBe("connected")
    const top = await adapter.post(encodeLarkThread(appId, chatId, "chat"), {
      title: "Amira connector live test",
      tone: "info",
      body: [{ type: "markdown", text: `Started ${new Date().toISOString()}` }],
      actions: [
        { id: "approve", label: "Allow once", value: "live1", style: "primary" },
        { id: "deny", label: "Deny", value: "live1", style: "danger" },
      ],
      fallbackText: "Amira connector live test",
    })
    const thread = encodeLarkThread(appId, chatId, top.id)
    const reply = await adapter.post(thread, "threaded reply")
    await adapter.edit!(reply, "threaded reply (edited)")
    const s = await adapter.openStream!(thread, { text: "", tasks: [], status: "Thinking…" })
    let text = ""
    for (const w of "streaming works by sending the full text with an increasing sequence".split(" ")) {
      text += `${w} `
      await s.update({
        text,
        tasks: [{ id: "1", title: "bash · echo", state: "running" }],
        status: "Running bash",
      })
      await Bun.sleep(300)
    }
    await s.finish(
      { text, tasks: [{ id: "1", title: "bash · echo", state: "done" }] },
      { outcome: "done", summary: text },
    )
    console.log("health:", adapter.health())
  }, 60_000)

  test.skipIf(!waitS)(
    "receive messages and clicks for FEISHU_LIVE_WAIT_S seconds",
    async () => {
      console.log(`Message the bot in ${chatId} and click the buttons; waiting ${waitS}s…`)
      await Bun.sleep(waitS * 1000)
      for (const e of seen) console.log(JSON.stringify({ ...e, raw: undefined }))
      expect(seen.length).toBeGreaterThan(0)
    },
    (waitS + 30) * 1000,
  )
})
