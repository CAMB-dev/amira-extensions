import { describe, expect, test } from "bun:test"
import {
  decodeActionValue,
  type ReceiveEvent,
  toInboundAction,
  toInboundMembership,
  toInboundMessage,
  toMs,
} from "../../src/adapters/lark/inbound.ts"
import { parseMessageText, type RawMessage } from "../../src/adapters/lark/mentions.ts"
import { decodeLarkThread, encodeLarkThread, larkChatKey, larkUserKey } from "../../src/adapters/lark/refs.ts"

const APP = "cli_0123456789abcdef"
const BOT = "ou_bot"

/** Fixture → what EventDispatcher hands the handler: header and event merged. */
async function fixture(name: string): Promise<Record<string, unknown>> {
  const body = (await Bun.file(`${import.meta.dir}/../fixtures/lark/${name}.json`).json()) as {
    header: Record<string, unknown>
    event: Record<string, unknown>
  }
  return { ...body.header, ...body.event }
}

function msg(text: string, mentions: RawMessage["mentions"], type = "text", content?: string): RawMessage {
  return {
    message_id: "om_x",
    chat_id: "oc",
    chat_type: "group",
    message_type: type,
    content: content ?? JSON.stringify({ text }),
    mentions,
  }
}
const bot = { key: "@_user_1", id: { open_id: BOT }, name: "Amira" }
const bob = { key: "@_user_2", id: { open_id: "ou_bob" }, name: "Bob" }
const zed = { key: "@_user_10", id: { open_id: "ou_z" }, name: "Zed" }

describe("mentions", () => {
  const cases: [string, RawMessage, { mentionsBot: boolean; text: string; mentionAll?: boolean }][] = [
    ["bot only", msg("@_user_1 hello", [bot]), { mentionsBot: true, text: "hello" }],
    ["other user", msg("@_user_2 hello", [bob]), { mentionsBot: false, text: "@Bob hello" }],
    ["both", msg("@_user_2 @_user_1 ping bob", [bob, bot]), { mentionsBot: true, text: "@Bob ping bob" }],
    ["bot in the middle", msg("please @_user_1 run it", [bot]), { mentionsBot: true, text: "please run it" }],
    [
      "@all is not the bot",
      msg("@_all deploy?", []),
      { mentionsBot: false, text: "@all deploy?", mentionAll: true },
    ],
    ["_user_1 vs _user_10", msg("@_user_10 x @_user_1", [bot, zed]), { mentionsBot: true, text: "@Zed x" }],
    [
      "_user_10 before _user_1 in list",
      msg("@_user_10 x @_user_1", [zed, bot]),
      { mentionsBot: true, text: "@Zed x" },
    ],
    [
      "post message",
      msg(
        "",
        [bot],
        "post",
        JSON.stringify({
          title: "",
          content: [
            [
              { tag: "at", user_id: "@_user_1", user_name: "Amira" },
              { tag: "text", text: " build it" },
            ],
          ],
        }),
      ),
      { mentionsBot: true, text: "build it" },
    ],
    [
      "post per locale",
      msg(
        "",
        [],
        "post",
        JSON.stringify({ zh_cn: { title: "T", content: [[{ tag: "text", text: "hi" }]] } }),
      ),
      { mentionsBot: false, text: "T\nhi" },
    ],
    ["no bot id known", msg("@_user_1 hello", [bot]), { mentionsBot: false, text: "@Amira hello" }],
  ]
  for (const [name, m, want] of cases) {
    test(name, () => {
      const p = parseMessageText(m, name === "no bot id known" ? undefined : BOT)
      expect(p.text).toBe(want.text)
      expect(p.mentionsBot).toBe(want.mentionsBot)
      if (want.mentionAll !== undefined) expect(p.mentionAll).toBe(want.mentionAll)
    })
  }
  test("non-text types become markers", () => {
    expect(parseMessageText(msg("", [], "image", '{"image_key":"x"}'), BOT).text).toBe("[image]")
    expect(parseMessageText(msg("", [], "file", '{"file_name":"a.log"}'), BOT).text).toBe("[file a.log]")
    expect(parseMessageText(msg("", [], "share_chat", "{}"), BOT).text).toBe("[share_chat]")
    expect(parseMessageText(msg("", [], "text", "not json"), BOT).text).toBe("")
  })
})

describe("refs", () => {
  test("round trip and escaping", () => {
    const t = encodeLarkThread(APP, "oc_a:b", "om_1")
    expect(t).toBe(`lark:${APP}:oc_a%3Ab:om_1`)
    expect(decodeLarkThread(t)).toEqual({ appId: APP, chatId: "oc_a:b", root: "om_1" })
    expect(larkChatKey(APP, "oc_1")).toBe(`lark:${APP}:oc_1`)
    expect(larkUserKey("ou_1")).toBe("lark:ou_1")
    expect(() => decodeLarkThread("fake:x:y:z")).toThrow()
  })
})

describe("inbound conversion from fixtures", () => {
  const ctx = { appId: APP, botOpenId: BOT, now: () => 42 }

  test("DM text", async () => {
    const e = toInboundMessage((await fixture("receive-dm-text")) as unknown as ReceiveEvent, ctx)
    expect(e).toMatchObject({
      kind: "message",
      thread: `lark:${APP}:oc_dm:dm`,
      chat: `lark:${APP}:oc_dm`,
      chatType: "dm",
      at: 1765440000000,
      msg: { id: "om_dm_1" },
      from: { platform: "lark", userId: "ou_alice", isBot: false },
      text: "run the tests please",
      mentionsBot: false,
      isThreadRoot: true,
    })
  })

  test("group @bot starts a thread rooted at the message", async () => {
    const e = toInboundMessage((await fixture("receive-group-mention")) as unknown as ReceiveEvent, ctx)
    expect(e.thread).toBe(`lark:${APP}:oc_group:om_grp_1`)
    expect(e.chatType).toBe("group")
    expect(e.mentionsBot).toBe(true)
    expect(e.isThreadRoot).toBe(true)
    expect(e.text).toBe("clear the build dir and rerun")
  })

  test("group post with _user_1 / _user_10 / @_all, code block kept", async () => {
    const e = toInboundMessage((await fixture("receive-group-post-mentions")) as unknown as ReceiveEvent, ctx)
    expect(e.mentionsBot).toBe(true)
    expect(e.text).toBe("Deploy\n@Zed and check this, @all\n\n```bash\nbun test\n  --watch\n```")
  })

  test("thread reply maps to the root's thread", async () => {
    const e = toInboundMessage((await fixture("receive-thread-reply")) as unknown as ReceiveEvent, ctx)
    expect(e.thread).toBe(`lark:${APP}:oc_group:om_grp_1`)
    expect(e.isThreadRoot).toBe(false)
    expect(e.mentionsBot).toBe(false)
    expect(e.from.userId).toBe("ou_bob")
  })

  test("image", async () => {
    const e = toInboundMessage((await fixture("receive-group-image")) as unknown as ReceiveEvent, ctx)
    expect(e.text).toBe("[image]")
  })

  test("bot's own message is marked isBot", async () => {
    const f = (await fixture("receive-group-mention")) as unknown as ReceiveEvent
    const e = toInboundMessage({ ...f, sender: { sender_id: { open_id: BOT }, sender_type: "app" } }, ctx)
    expect(e.from.isBot).toBe(true)
  })

  test("membership", async () => {
    const add = toInboundMembership((await fixture("bot-added")) as never, ctx, true)
    expect(add).toMatchObject({
      kind: "membership",
      joined: true,
      chat: `lark:${APP}:oc_group`,
      thread: `lark:${APP}:oc_group:chat`,
      chatType: "group",
      by: { platform: "lark", userId: "ou_alice" },
      at: 1765440000000,
    })
    expect(toInboundMembership((await fixture("bot-deleted")) as never, ctx, false).joined).toBe(false)
  })

  test("card action, object and string values", async () => {
    const where = { thread: `lark:${APP}:oc_group:om_root`, chatType: "group" as const }
    const a = toInboundAction((await fixture("card-action-object")) as never, ctx, where)
    expect(a).toMatchObject({
      kind: "action",
      thread: where.thread,
      chat: `lark:${APP}:oc_group`,
      msg: { id: "om_card_1", thread: where.thread },
      from: { userId: "ou_alice" },
      actionId: "approve",
      value: "a7k2m9qd",
      at: 42,
    })
    const b = toInboundAction((await fixture("card-action-string")) as never, ctx, where)
    expect(b.actionId).toBe("deny")
    expect(b.value).toBe("a7k2m9qd")
  })

  test("decodeActionValue odd shapes", () => {
    expect(decodeActionValue({ value: "plain", name: "btn" })).toEqual({ actionId: "btn", value: "plain" })
    expect(decodeActionValue({ value: { approval: "x" } })).toEqual({
      actionId: "",
      value: '{"approval":"x"}',
    })
    expect(decodeActionValue({ value: { a: "approve" } })).toEqual({ actionId: "approve", value: undefined })
    expect(decodeActionValue(undefined)).toEqual({ actionId: "", value: undefined })
  })

  test("toMs handles s / ms / µs", () => {
    expect(toMs("1765440000", 0)).toBe(1765440000000)
    expect(toMs("1765440000000", 0)).toBe(1765440000000)
    expect(toMs("1765440000000000", 0)).toBe(1765440000000)
    expect(toMs(undefined, 7)).toBe(7)
  })
})
