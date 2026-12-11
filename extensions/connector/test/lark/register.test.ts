// Contract test for the scan-to-create device flow (spec §12.5). The fake accounts service follows
// what node-sdk 1.77.0 registerApp expects and what the spike observed live: form-urlencoded POSTs to
// /oauth/v1/app/registration, pending / slow_down as HTTP 400 with a JSON body.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { gunzipSync } from "node:zlib"
import {
  beginRegistration,
  encodeAddons,
  pollRegistration,
  type RegistrationPoll,
  waitForRegistration,
} from "../../src/adapters/lark/register.ts"

interface Hit {
  host: "feishu" | "lark"
  form: Record<string, string>
  contentType: string | null
}

type Reply = { status: number; body: unknown }
let hits: Hit[] = []
let beginReply: Reply
let pollReplies: Record<"feishu" | "lark", Reply[]>

function makeServer(host: "feishu" | "lark") {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname !== "/oauth/v1/app/registration" || req.method !== "POST")
        return new Response("no", { status: 404 })
      const form = Object.fromEntries(new URLSearchParams(await req.text()))
      hits.push({ host, form, contentType: req.headers.get("content-type") })
      if (form.action === "begin") return Response.json(beginReply.body, { status: beginReply.status })
      const next = pollReplies[host].shift() ?? { status: 400, body: { error: "authorization_pending" } }
      return Response.json(next.body, { status: next.status })
    },
  })
}

const feishu = makeServer("feishu")
const lark = makeServer("lark")
const hosts = { feishu: `http://127.0.0.1:${feishu.port}`, lark: `http://127.0.0.1:${lark.port}` }

const BEGIN_OK = {
  device_code: "dc_123",
  user_code: "ABCD-EFGH",
  verification_uri: "https://open.feishu.cn/page/launcher",
  verification_uri_complete: "https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH",
  expires_in: 3600,
  interval: 5,
}
const PENDING: Reply = {
  status: 400,
  body: { error: "authorization_pending", error_description: "pending", code: 20094 },
}

beforeAll(() => {
  hits = []
})
afterAll(() => {
  feishu.stop(true)
  lark.stop(true)
})

function reset(begin: Reply = { status: 200, body: BEGIN_OK }) {
  hits = []
  beginReply = begin
  pollReplies = { feishu: [], lark: [] }
}

describe("beginRegistration", () => {
  test("sends the begin form and builds the QR link", async () => {
    reset()
    const t0 = Date.now()
    const s = await beginRegistration({ brand: "feishu", collectGroupMessages: false, hosts })
    expect(hits).toHaveLength(1)
    expect(hits[0]!.host).toBe("feishu")
    expect(hits[0]!.contentType).toContain("application/x-www-form-urlencoded")
    expect(hits[0]!.form).toEqual({
      action: "begin",
      archetype: "PersonalAgent",
      auth_method: "client_secret",
      request_user_info: "open_id tenant_brand",
    })
    expect(s.deviceCode).toBe("dc_123")
    expect(s.userCode).toBe("ABCD-EFGH")
    expect(s.intervalMs).toBe(5000)
    expect(s.expiresAt).toBeGreaterThanOrEqual(t0 + 3600_000)
    const u = new URL(s.url)
    expect(u.origin + u.pathname).toBe("https://open.feishu.cn/page/launcher")
    expect(u.searchParams.get("user_code")).toBe("ABCD-EFGH")
    expect(u.searchParams.get("from")).toBe("sdk")
    expect(u.searchParams.get("tp")).toBe("sdk")
    expect(u.searchParams.get("source")).toBe("node-sdk/amira")
    expect(u.searchParams.has("addons")).toBe(false)
    expect(u.searchParams.has("name")).toBe(false)
    expect(s.url.length).toBeLessThan(140)
  })

  test("group_msg addon is gzip + base64url without padding and decodes back", async () => {
    reset()
    const s = await beginRegistration({ brand: "feishu", collectGroupMessages: true, hosts })
    const addons = new URL(s.url).searchParams.get("addons")!
    expect(addons).toMatch(/^[A-Za-z0-9_-]+$/)
    const json = JSON.parse(gunzipSync(Buffer.from(addons, "base64url")).toString())
    expect(json).toEqual({ scopes: { tenant: ["im:message.group_msg"] } })
    expect(encodeAddons(json)).toBe(addons)
  })

  test("accepts the older expire_in spelling and defaults the interval", async () => {
    reset({ status: 200, body: { ...BEGIN_OK, expires_in: undefined, expire_in: 600, interval: undefined } })
    const t0 = Date.now()
    const s = await beginRegistration({ brand: "feishu", collectGroupMessages: false, hosts })
    expect(s.expiresAt).toBeGreaterThanOrEqual(t0 + 600_000)
    expect(s.expiresAt).toBeLessThan(t0 + 601_000 + 1000)
    expect(s.intervalMs).toBe(5000)
  })

  test("lark brand begins on the Lark accounts host", async () => {
    reset()
    const s = await beginRegistration({ brand: "lark", collectGroupMessages: false, hosts })
    expect(hits[0]!.host).toBe("lark")
    expect(s.host).toBe(hosts.lark)
  })

  test("throws a readable error when begin fails", async () => {
    reset({ status: 400, body: { error: "invalid_request", error_description: "bad archetype" } })
    await expect(beginRegistration({ brand: "feishu", collectGroupMessages: false, hosts })).rejects.toThrow(
      "bad archetype",
    )
  })
})

describe("pollRegistration", () => {
  async function started() {
    reset()
    const s = await beginRegistration({ brand: "feishu", collectGroupMessages: false, hosts })
    hits = []
    return s
  }

  test("pending (HTTP 400, code 20094)", async () => {
    const s = await started()
    pollReplies.feishu.push(PENDING)
    expect(await pollRegistration(s)).toEqual({ state: "pending" })
    expect(hits[0]!.form).toEqual({ action: "poll", device_code: "dc_123" })
  })

  test("slow_down adds 5 s to the interval", async () => {
    const s = await started()
    pollReplies.feishu.push({ status: 400, body: { error: "slow_down" } })
    expect(await pollRegistration(s)).toEqual({ state: "slow_down", intervalMs: 10_000 })
    expect(s.intervalMs).toBe(10_000)
  })

  test("access_denied, expired_token, invalid_grant", async () => {
    const s = await started()
    pollReplies.feishu.push(
      { status: 400, body: { error: "access_denied" } },
      { status: 400, body: { error: "expired_token" } },
      { status: 400, body: { error: "invalid_grant", error_description: "device code used" } },
    )
    expect(await pollRegistration(s)).toEqual({ state: "denied" })
    expect(await pollRegistration(s)).toEqual({ state: "expired" })
    expect(await pollRegistration(s)).toEqual({ state: "error", message: "device code used" })
  })

  test("expired locally without a request once expiresAt passes", async () => {
    const s = await started()
    s.expiresAt = Date.now() - 1
    expect(await pollRegistration(s)).toEqual({ state: "expired" })
    expect(hits).toHaveLength(0)
  })

  test("success returns credentials and the scanning user's open_id", async () => {
    const s = await started()
    pollReplies.feishu.push({
      status: 200,
      body: {
        client_id: "cli_0123456789abcdef",
        client_secret: "sec",
        user_info: { open_id: "ou_me", tenant_brand: "feishu" },
      },
    })
    expect(await pollRegistration(s)).toEqual({
      state: "done",
      appId: "cli_0123456789abcdef",
      appSecret: "sec",
      openId: "ou_me",
      brand: "feishu",
    })
  })

  test("tenant_brand=lark switches the host once and polls there", async () => {
    const s = await started()
    pollReplies.feishu.push({
      status: 400,
      body: { error: "authorization_pending", user_info: { tenant_brand: "lark" } },
    })
    pollReplies.lark.push(PENDING, {
      status: 200,
      body: {
        client_id: "cli_0123456789abcdef",
        client_secret: "sec",
        user_info: { open_id: "ou_me", tenant_brand: "lark" },
      },
    })
    expect(await pollRegistration(s)).toEqual({ state: "pending" })
    expect(hits.map((h) => h.host)).toEqual(["feishu", "lark"])
    expect(s.host).toBe(hosts.lark)
    const done = await pollRegistration(s)
    expect(done).toMatchObject({ state: "done", brand: "lark" })
    expect(hits.map((h) => h.host)).toEqual(["feishu", "lark", "lark"])
  })

  test("network failure is an error state, not a throw", async () => {
    const s = await started()
    s.host = "http://127.0.0.1:1"
    const p = await pollRegistration(s)
    expect(p.state).toBe("error")
  })
})

describe("waitForRegistration", () => {
  test("polls until done, reporting every tick, sleeping intervalMs (slow_down grows it)", async () => {
    reset()
    const s = await beginRegistration({ brand: "feishu", collectGroupMessages: false, hosts })
    pollReplies.feishu.push(PENDING, { status: 400, body: { error: "slow_down" } }, PENDING, {
      status: 200,
      body: { client_id: "cli_0123456789abcdef", client_secret: "sec", user_info: { open_id: "ou_me" } },
    })
    const ticks: RegistrationPoll["state"][] = []
    const sleeps: number[] = []
    const r = await waitForRegistration(s, {
      signal: new AbortController().signal,
      onTick: (p) => ticks.push(p.state),
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    expect(r).toMatchObject({ state: "done", appId: "cli_0123456789abcdef", brand: "feishu" })
    expect(ticks).toEqual(["pending", "slow_down", "pending", "done"])
    expect(sleeps).toEqual([5000, 5000, 10_000, 10_000])
  })

  test("stops on denied", async () => {
    reset()
    const s = await beginRegistration({ brand: "feishu", collectGroupMessages: false, hosts })
    pollReplies.feishu.push({ status: 400, body: { error: "access_denied" } })
    const r = await waitForRegistration(s, { signal: new AbortController().signal, sleep: async () => {} })
    expect(r).toEqual({ state: "denied" })
  })

  test("abort rejects", async () => {
    reset()
    const s = await beginRegistration({ brand: "feishu", collectGroupMessages: false, hosts })
    const ac = new AbortController()
    const p = waitForRegistration(s, { signal: ac.signal })
    ac.abort(new Error("cancelled"))
    await expect(p).rejects.toThrow("cancelled")
  })
})
