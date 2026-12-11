// createLarkAdapter end to end against the fake gateway + fake REST (test/lark/helpers/fake-lark.ts):
// the real SDK WSClient connects to a local Bun.serve, events arrive as protobuf frames, and the
// acks it sends back are inspected.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import {
  createLarkAdapter,
  LARK_CAPABILITIES,
  type LarkAdapterOptions,
} from "../../src/adapters/lark/index.ts"
import type { ActionReply, Inbound, PlatformAdapter } from "../../src/core/types.ts"
import { ConnectorError } from "../../src/core/types.ts"
import { createFakeLark, FAKE_APP_ID, FAKE_SECRET } from "./helpers/fake-lark.ts"

const fake = createFakeLark()
afterAll(() => fake.stop())

async function fixture(name: string): Promise<Record<string, unknown>> {
  return (await Bun.file(`${import.meta.dir}/../fixtures/lark/${name}.json`).json()) as Record<
    string,
    unknown
  >
}

/** Same fixture with fresh ids, so dedup does not swallow it across tests. */
function withIds(
  body: Record<string, unknown>,
  eventId: string,
  messageId?: string,
  extra: Record<string, unknown> = {},
) {
  const b = structuredClone(body) as {
    header: Record<string, unknown>
    event: Record<string, Record<string, unknown>>
  }
  b.header.event_id = eventId
  if (messageId && b.event.message) b.event.message.message_id = messageId
  if (b.event.message) Object.assign(b.event.message, extra)
  if (b.event.context) Object.assign(b.event.context, extra)
  return b
}

type Handler = (e: Inbound) => Promise<ActionReply | undefined> | undefined
let handler: Handler = () => undefined
const received: Inbound[] = []
const sleeps: number[] = []
let adapter: PlatformAdapter
const ac = new AbortController()
const T = `lark:${FAKE_APP_ID}`

function make(over: Partial<LarkAdapterOptions> = {}) {
  return createLarkAdapter({
    appId: FAKE_APP_ID,
    appSecret: FAKE_SECRET,
    brand: "feishu",
    domain: fake.url,
    actionBudgetMs: 400,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    ...over,
  })
}

beforeAll(async () => {
  adapter = make()
  expect(adapter.health().state).toBe("stopped")
  await adapter.start((e) => {
    received.push(e)
    return handler(e)
  }, ac.signal)
})
afterAll(() => ac.abort())
afterEach(() => {
  handler = () => undefined
  received.length = 0
  sleeps.length = 0
})

describe("start", () => {
  test("connected, bot identity from bot/v3/info, endpoint discovery used", () => {
    expect(adapter.health().state).toBe("connected")
    expect(adapter.botIdentity).toEqual({ platform: "lark", userId: "ou_bot", name: "Amira", isBot: true })
    expect(fake.endpointCalls).toBeGreaterThanOrEqual(1)
    expect(fake.connected).toBe(1)
  })

  test("wrong secret: start rejects with auth and health says auth_failed", async () => {
    const bad = make({ appSecret: "wrong" })
    const e = await bad.start(() => undefined, new AbortController().signal).catch((x) => x)
    expect(e).toBeInstanceOf(ConnectorError)
    expect((e as ConnectorError).kind).toBe("auth")
    expect(bad.health().state).toBe("auth_failed")
  })

  test("malformed app id is rejected before any network call", async () => {
    const bad = make({ appId: "cli_nope" })
    const before = fake.requests.length
    await expect(bad.start(() => undefined, new AbortController().signal)).rejects.toThrow("invalid App ID")
    expect(fake.requests.length).toBe(before)
  })

  test("abort closes the connection", async () => {
    const own = new AbortController()
    const a = make()
    await a.start(() => undefined, own.signal)
    expect(fake.connected).toBe(2)
    own.abort()
    expect(a.health().state).toBe("stopped")
    await fake.waitFor(() => fake.connected === 1)
  })
})

describe("inbound", () => {
  test("message is acked at once even while the handler is still running", async () => {
    let release!: () => void
    handler = () =>
      new Promise((res) => {
        release = () => res(undefined)
      })
    fake.push("f-msg-1", withIds(await fixture("receive-group-mention"), "ev_a1", "om_a1"))
    const ack = await fake.waitAck("f-msg-1")
    expect(ack.code).toBe(200)
    expect(received).toHaveLength(1)
    const e = received[0]!
    expect(e).toMatchObject({
      kind: "message",
      thread: `${T}:oc_group:om_a1`,
      mentionsBot: true,
      text: "clear the build dir and rerun",
    })
    release()
    expect(adapter.health().lastEventAt).toBeGreaterThan(0)
  })

  test("dedup by event_id and by message_id", async () => {
    const body = await fixture("receive-dm-text")
    fake.push("f-d1", withIds(body, "ev_dup", "om_dup"))
    fake.push("f-d2", withIds(body, "ev_dup", "om_dup")) // redelivery, same event
    fake.push("f-d3", withIds(body, "ev_dup_other", "om_dup")) // same message, new event id
    await fake.waitAck("f-d3")
    await Bun.sleep(20)
    expect(received.filter((e) => e.kind === "message" && e.msg.id === "om_dup")).toHaveLength(1)
    // duplicates are still acked so the platform stops redelivering
    expect((await fake.waitAck("f-d2")).code).toBe(200)
  })

  test("membership events", async () => {
    fake.push("f-add", await fixture("bot-added"))
    fake.push("f-del", await fixture("bot-deleted"))
    await fake.waitAck("f-del")
    await Bun.sleep(10)
    expect(received.map((e) => e.kind === "membership" && e.joined)).toEqual([true, false])
  })

  test("card click on a card we posted: ActionReply comes back in the ack as toast + raw card", async () => {
    const thread = `${T}:oc_group:om_root1`
    const ref = await adapter.post(thread, {
      body: [{ type: "markdown", text: "Allow?" }],
      fallbackText: "Allow?",
    })
    handler = async (e) => {
      await Bun.sleep(50)
      if (e.kind !== "action") return undefined
      return {
        toast: { text: `ok ${e.actionId} ${e.value}`, tone: "success" },
        card: {
          title: "Allowed",
          tone: "ok",
          body: [{ type: "markdown", text: "by you" }],
          fallbackText: "Allowed",
        },
      }
    }
    fake.push(
      "f-card-1",
      withIds(await fixture("card-action-object"), "ev_c1", undefined, { open_message_id: ref.id }),
    )
    const ack = await fake.waitAck("f-card-1")
    expect(ack.code).toBe(200)
    const data = ack.data as {
      toast: { type: string; content: string }
      card: { type: string; data: { header: unknown } }
    }
    expect(data.toast).toEqual({ type: "success", content: "ok approve a7k2m9qd" })
    expect(data.card.type).toBe("raw")
    expect(data.card.data.header).toMatchObject({ template: "green" })
    expect(received[0]).toMatchObject({
      kind: "action",
      thread,
      msg: { id: ref.id, thread },
      chatType: "group",
    })
  })

  test("slow handler: ack goes out empty within the budget", async () => {
    handler = () => Bun.sleep(3000).then(() => ({ toast: { text: "late" } }))
    const t0 = Date.now()
    fake.push("f-card-2", withIds(await fixture("card-action-string"), "ev_c2"))
    const ack = await fake.waitAck("f-card-2", 3000)
    expect(ack.at - t0).toBeLessThan(1500) // budget 400 ms here (2.5 s by default)
    expect(ack.code).toBe(200)
    expect(ack.data).toBeUndefined()
  })

  test("click on an unknown card: thread root looked up from the message", async () => {
    handler = () => Promise.resolve(undefined)
    fake.push(
      "f-card-3",
      withIds(await fixture("card-action-object"), "ev_c3", undefined, { open_message_id: "om_old" }),
    )
    await fake.waitAck("f-card-3")
    expect(received[0]?.thread).toBe(`${T}:oc_group:om_root_from_get`)
  })

  test("click in a DM (chat type learned from inbound messages) maps to the DM thread", async () => {
    fake.push("f-dm-x", withIds(await fixture("receive-dm-text"), "ev_dm_x", "om_dm_x"))
    await fake.waitAck("f-dm-x")
    received.length = 0
    fake.push(
      "f-card-4",
      withIds(await fixture("card-action-object"), "ev_c4", undefined, {
        open_message_id: "om_q",
        open_chat_id: "oc_dm",
      }),
    )
    await fake.waitAck("f-card-4")
    expect(received[0]).toMatchObject({ thread: `${T}:oc_dm:dm`, chatType: "dm" })
  })
})

describe("outbound", () => {
  test("card edits (PATCH) carry no edit cap, so edit-mode streams do not roll over every 18 edits", () => {
    expect(LARK_CAPABILITIES.edit).toBe(true)
    expect(LARK_CAPABILITIES.maxEditsPerMessage).toBeUndefined()
  })

  test("DM: create in the chat; group thread: reply in thread to the root; overrides", async () => {
    const n = fake.requests.length
    const dm = await adapter.post(`${T}:oc_dm:dm`, "hello **there**", { idempotencyKey: "k1" })
    const grp = await adapter.post(`${T}:oc_group:om_root2`, "in thread")
    await adapter.post(`${T}:oc_group:om_root2`, "quoted", { replyTo: "om_other", inThread: false })
    await adapter.post(`${T}:oc_dm:dm`, "quote in dm", { replyTo: "om_dm_1" })
    const [create, reply1, reply2, reply3] = fake.requests.slice(n)
    expect(create!.path).toBe("/open-apis/im/v1/messages")
    expect(create!.query).toEqual({ receive_id_type: "chat_id" })
    expect(create!.body).toMatchObject({ receive_id: "oc_dm", msg_type: "interactive", uuid: "k1" })
    const card = JSON.parse(String(create!.body!.content))
    expect(card.body.elements[0]).toEqual({ tag: "markdown", content: "hello **there**" })
    expect(dm.thread).toBe(`${T}:oc_dm:dm`)
    expect(reply1!.path).toBe("/open-apis/im/v1/messages/om_root2/reply")
    expect(reply1!.body).toMatchObject({ msg_type: "interactive", reply_in_thread: true })
    expect(grp.thread).toBe(`${T}:oc_group:om_root2`)
    expect(reply2!.path).toBe("/open-apis/im/v1/messages/om_other/reply")
    expect(reply2!.body).toMatchObject({ reply_in_thread: false })
    expect(reply3!.path).toBe("/open-apis/im/v1/messages/om_dm_1/reply")
    expect(reply3!.body).toMatchObject({ reply_in_thread: false })
    expect(create!.auth).toMatch(/^Bearer t-/)
  })

  test("membership thread posts a top-level message", async () => {
    const n = fake.requests.length
    await adapter.post(`${T}:oc_group:chat`, "hi all")
    expect(fake.requests[n]!.path).toBe("/open-apis/im/v1/messages")
  })

  test("edit patches the card", async () => {
    const ref = await adapter.post(`${T}:oc_dm:dm`, "v1")
    await adapter.edit!(ref, "v2")
    const patch = fake.find("PATCH", `/open-apis/im/v1/messages/${ref.id}`)[0]!
    expect(JSON.parse(String(patch.body!.content)).body.elements[0].content).toBe("v2")
  })

  test("429: waits x-ogw-ratelimit-reset and retries", async () => {
    fake.queue("POST /open-apis/im/v1/messages", {
      status: 429,
      body: { code: 99991400, msg: "too many requests" },
      headers: { "x-ogw-ratelimit-reset": "2" },
    })
    const ref = await adapter.post(`${T}:oc_rl:dm`, "x")
    expect(ref.id).toMatch(/^om_gen_/)
    expect(sleeps).toContain(2000)
  })

  test("429 four times: rate_limited with retryAfterMs", async () => {
    for (let i = 0; i < 4; i++) {
      fake.queue("POST /open-apis/im/v1/messages", {
        status: 400,
        body: { code: 99991400, msg: "rate" },
        headers: { "x-ogw-ratelimit-reset": "3" },
      })
    }
    const e = (await adapter.post(`${T}:oc_rl2:dm`, "x").catch((x) => x)) as ConnectorError
    expect(e.kind).toBe("rate_limited")
    expect(e.retryAfterMs).toBe(3000)
    expect(sleeps.filter((s) => s === 3000)).toHaveLength(3)
  })

  test("error codes map to ConnectorError kinds", async () => {
    fake.queue("POST /open-apis/im/v1/messages", {
      status: 400,
      body: { code: 230002, msg: "bot not in chat" },
    })
    expect(((await adapter.post(`${T}:oc_x:dm`, "x").catch((x) => x)) as ConnectorError).kind).toBe(
      "forbidden",
    )
    fake.queue("POST /open-apis/im/v1/messages", { status: 400, body: { code: 230099, msg: "too long" } })
    const tl = (await adapter.post(`${T}:oc_x:dm`, "x").catch((x) => x)) as ConnectorError
    expect(tl.kind).toBe("too_long")
    expect(tl.platformCode).toBe(230099)
  })

  test("expired token: refreshed once and the call retried", async () => {
    const tokensBefore = fake.find("POST", "/open-apis/auth/v3/tenant_access_token").length
    fake.queue("POST /open-apis/im/v1/messages", {
      status: 400,
      body: { code: 99991663, msg: "invalid token" },
    })
    await adapter.post(`${T}:oc_tok:dm`, "x")
    expect(fake.find("POST", "/open-apis/auth/v3/tenant_access_token").length).toBe(tokensBefore + 1)
  })

  test("per-chat rate limit: the 5th send to one chat waits", async () => {
    const own = make({ rateLimit: { perSecond: 4, burst: 4 } })
    const chat = `${T}:oc_burst:dm`
    for (let i = 0; i < 5; i++) await own.post(chat, `m${i}`)
    expect(sleeps.some((s) => s > 0 && s <= 250)).toBe(true)
  })

  test("react on / off", async () => {
    const ref = { thread: `${T}:oc_dm:dm`, id: "om_r1" }
    await adapter.react!(ref, "ack", true)
    await adapter.react!(ref, "ack", true) // no second reaction
    await adapter.react!(ref, "ack", false)
    const adds = fake.find("POST", "/open-apis/im/v1/messages/om_r1/reactions")
    expect(adds).toHaveLength(1)
    expect(adds[0]!.body).toEqual({ reaction_type: { emoji_type: "OnIt" } })
    expect(fake.find("DELETE", "/open-apis/im/v1/messages/om_r1/reactions/")).toHaveLength(1)
  })
})

describe("streaming", () => {
  test("CardKit: create → send by card_id → element content with increasing sequence → settings", async () => {
    const n = fake.requests.length
    const thread = `${T}:oc_group:om_s1`
    const s = await adapter.openStream!(thread, { text: "", tasks: [], status: "Thinking…" })
    await s.update({ text: "Hel", tasks: [], status: "Thinking…" })
    await s.update({
      text: "Hello",
      tasks: [{ id: "t1", title: "bash · ls", state: "running" }],
      status: "Running bash",
    })
    await s.update({
      text: "Hello",
      tasks: [{ id: "t1", title: "bash · ls", state: "running" }],
      status: "Running bash",
    })
    await s.finish(
      { text: "Hello world", tasks: [{ id: "t1", title: "bash · ls", state: "done" }] },
      { outcome: "done", summary: "Hello world" },
    )
    const reqs = fake.requests.slice(n)
    const create = reqs[0]!
    expect(create.path).toBe("/open-apis/cardkit/v1/cards")
    expect(create.body!.type).toBe("card_json")
    const cardJson = JSON.parse(String(create.body!.data))
    expect(cardJson.config.streaming_mode).toBe(true)
    expect(cardJson.config.streaming_config).toEqual({
      print_frequency_ms: { default: 50 },
      print_step: { default: 2 },
      print_strategy: "fast",
    })
    expect(cardJson.body.elements.map((e: { element_id: string }) => e.element_id)).toEqual([
      "st",
      "tk",
      "md",
    ])
    const send = reqs[1]!
    expect(send.path).toBe("/open-apis/im/v1/messages/om_s1/reply")
    const cardId = JSON.parse(String(send.body!.content)).data.card_id
    expect(JSON.parse(String(send.body!.content))).toEqual({ type: "card", data: { card_id: cardId } })
    expect(s.msg.thread).toBe(thread)

    const contents = reqs.filter((r) => r.path.includes("/elements/"))
    // update 1: md; update 2: st, tk, md; update 3: nothing; finish: st, tk, md
    expect(contents.map((r) => r.path.split("/")[7])).toEqual(["md", "st", "tk", "md", "st", "tk", "md"])
    const seqs = reqs
      .filter((r) => r.path.startsWith(`/open-apis/cardkit/v1/cards/${cardId}/`))
      .map((r) => r.body!.sequence as number)
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(contents[0]!.body).toEqual({ content: "Hel", sequence: 1, uuid: `c_${cardId}_1` })
    expect(contents.at(-1)!.body!.content).toBe("Hello world")
    const settings = reqs.find((r) => r.path.endsWith("/settings"))!
    expect(settings.method).toBe("PATCH")
    expect(JSON.parse(String(settings.body!.settings))).toEqual({
      config: { streaming_mode: false, summary: { content: "Hello world" } },
    })
    expect(reqs.some((r) => r.method === "PUT" && r.path === `/open-apis/cardkit/v1/cards/${cardId}`)).toBe(
      false,
    )
    expect(s.startedAt).toBeGreaterThan(0)
  })

  test("error outcome also updates the card header", async () => {
    const n = fake.requests.length
    const s = await adapter.openStream!(`${T}:oc_dm:dm`, { text: "", tasks: [] })
    await s.finish({ text: "partial", tasks: [] }, { outcome: "error", summary: "Failed" })
    const reqs = fake.requests.slice(n)
    expect(reqs[1]!.path).toBe("/open-apis/im/v1/messages") // DM: created in the chat
    const upd = reqs.find(
      (r) => r.method === "PUT" && /^\/open-apis\/cardkit\/v1\/cards\/[^/]+$/.test(r.path),
    )!
    const card = JSON.parse(String((upd.body!.card as { data: string }).data))
    expect(card.header).toMatchObject({ template: "red", title: { content: "Failed" } })
    expect(card.config.streaming_mode).toBeUndefined()
  })

  test("CardKit not permitted: falls back to a normal card + message PATCH, noted in health", async () => {
    fake.queue("POST /open-apis/cardkit/v1/cards", {
      status: 400,
      body: { code: 99991672, msg: "scope cardkit:card:write missing" },
    })
    const n = fake.requests.length
    const s = await adapter.openStream!(`${T}:oc_group:om_s2`, { text: "", tasks: [], status: "Thinking…" })
    await s.update({ text: "abc", tasks: [] })
    await s.update({ text: "abc", tasks: [] }) // unchanged: no call
    await s.finish({ text: "abc def", tasks: [] }, { outcome: "aborted", summary: "Stopped" })
    const reqs = fake.requests.slice(n)
    expect(reqs.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /open-apis/cardkit/v1/cards",
      "POST /open-apis/im/v1/messages/om_s2/reply",
      `PATCH /open-apis/im/v1/messages/${s.msg.id}`,
      `PATCH /open-apis/im/v1/messages/${s.msg.id}`,
    ])
    const first = JSON.parse(String(reqs[1]!.body!.content))
    expect(first.config.update_multi).toBe(true)
    expect(first.config.streaming_mode).toBeUndefined()
    const last = JSON.parse(String(reqs[3]!.body!.content))
    expect(last.header).toMatchObject({ template: "orange" })
    expect(adapter.health().detail).toContain("CardKit unavailable")
  })

  test("transient CardKit failure is thrown, not hidden", async () => {
    fake.queue("POST /open-apis/cardkit/v1/cards", { status: 503, body: { code: 1, msg: "busy" } })
    const e = (await adapter.openStream!(`${T}:oc_dm:dm`, { text: "", tasks: [] }).catch(
      (x) => x,
    )) as ConnectorError
    expect(e.kind).toBe("transient")
  })
})
