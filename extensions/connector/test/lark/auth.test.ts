import { afterAll, describe, expect, test } from "bun:test"
import {
  checkLarkApp,
  fetchBotInfo,
  fetchTenantToken,
  isLarkAppId,
  maskAppId,
  maskSecret,
  TenantTokenSource,
} from "../../src/adapters/lark/auth.ts"
import { ConnectorError } from "../../src/core/types.ts"
import { createFakeLark, FAKE_APP_ID, FAKE_SECRET } from "./helpers/fake-lark.ts"

const fake = createFakeLark()
afterAll(() => fake.stop())
const creds = { appId: FAKE_APP_ID, appSecret: FAKE_SECRET, brand: "feishu" as const }

describe("auth", () => {
  test("tenant token + bot/v3/info", async () => {
    const t = await fetchTenantToken(creds, { baseUrl: fake.url })
    expect(t.token).toMatch(/^t-/)
    expect(t.expiresAt).toBeGreaterThan(Date.now() + 7000_000)
    const bot = await fetchBotInfo(t.token, "feishu", { baseUrl: fake.url })
    expect(bot).toEqual({ openId: "ou_bot", name: "Amira", activateStatus: 2, avatarUrl: undefined })
    const req = fake.find("GET", "/open-apis/bot/v3/info").at(-1)!
    expect(req.auth).toBe(`Bearer ${t.token}`)
  })

  test("wrong secret is an auth error", async () => {
    const e = await fetchTenantToken({ ...creds, appSecret: "nope" }, { baseUrl: fake.url }).catch((x) => x)
    expect(e).toBeInstanceOf(ConnectorError)
    expect((e as ConnectorError).kind).toBe("auth")
  })

  test("unreachable host is transient", async () => {
    const e = await fetchTenantToken(creds, { baseUrl: "http://127.0.0.1:1" }).catch((x) => x)
    expect((e as ConnectorError).kind).toBe("transient")
  })

  test("token source caches and refetches after invalidate", async () => {
    const src = new TenantTokenSource(creds, { baseUrl: fake.url })
    const before = fake.find("POST", "/open-apis/auth/v3/tenant_access_token").length
    const [a, b] = await Promise.all([src.get(), src.get()])
    expect(a).toBe(b)
    expect(await src.get()).toBe(a)
    expect(fake.find("POST", "/open-apis/auth/v3/tenant_access_token").length).toBe(before + 1)
    src.invalidate()
    expect(await src.get()).not.toBe(a)
  })

  test("checkLarkApp: ok, auth, not_ready, network, bad app id", async () => {
    expect(await checkLarkApp(creds, { baseUrl: fake.url })).toMatchObject({
      ok: true,
      bot: { name: "Amira" },
    })
    expect(await checkLarkApp({ ...creds, appSecret: "x" }, { baseUrl: fake.url })).toMatchObject({
      ok: false,
      reason: "auth",
    })
    fake.queue("GET /open-apis/bot/v3/info", {
      status: 400,
      body: { code: 230002, msg: "bot ability not enabled" },
    })
    const nr = await checkLarkApp(creds, { baseUrl: fake.url })
    expect(nr).toMatchObject({ ok: false, reason: "not_ready" })
    if (!nr.ok) {
      expect(nr.message).toContain("published")
      expect(nr.consoleUrl).toBe(`https://open.feishu.cn/app/${FAKE_APP_ID}`)
    }
    expect(await checkLarkApp(creds, { baseUrl: "http://127.0.0.1:1" })).toMatchObject({
      ok: false,
      reason: "network",
    })
    expect(await checkLarkApp({ ...creds, appId: "cli_x" })).toMatchObject({ ok: false, reason: "auth" })
    const lark = await checkLarkApp({ ...creds, brand: "lark", appId: "bad" })
    expect(!lark.ok && lark.consoleUrl).toBe("https://open.larksuite.com/app")
  })

  test("helpers", () => {
    expect(isLarkAppId(FAKE_APP_ID)).toBe(true)
    expect(isLarkAppId("cli_123")).toBe(false)
    expect(maskAppId(FAKE_APP_ID)).toBe("cli_0123…")
    expect(maskSecret("abcdefgh1234")).toBe("****1234")
  })
})
