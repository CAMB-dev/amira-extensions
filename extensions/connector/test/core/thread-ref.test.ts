import { describe, expect, test } from "bun:test"
import {
  chatKey,
  chatOf,
  decodeThread,
  dmThread,
  encodeThread,
  isDmThread,
  isThreadRef,
  userKey,
} from "../../src/core/thread-ref.ts"

describe("thread refs", () => {
  test("round-trip, including characters that need encoding", () => {
    const parts = { platform: "lark", workspace: "cli_a1b2c3d4e5f60718", chat: "oc_x:y/z%", root: "om_1" }
    const ref = encodeThread(parts)
    expect(ref.split(":")).toHaveLength(4)
    expect(decodeThread(ref)).toEqual(parts)
  })

  test("chat key is the first three parts", () => {
    const ref = encodeThread({ platform: "lark", workspace: "cli_1", chat: "oc_9", root: "om_5" })
    expect(chatOf(ref)).toBe("lark:cli_1:oc_9")
    expect(chatOf(ref)).toBe(chatKey("lark", "cli_1", "oc_9"))
  })

  test("dm threads", () => {
    const ref = dmThread("lark", "cli_1", "oc_dm")
    expect(ref).toBe("lark:cli_1:oc_dm:dm")
    expect(isDmThread(ref)).toBe(true)
    expect(isDmThread("lark:cli_1:oc_g:om_1")).toBe(false)
  })

  test("rejects malformed refs", () => {
    expect(() => decodeThread("lark:cli_1:oc")).toThrow()
    expect(() => decodeThread("lark::oc:om")).toThrow()
    expect(() => encodeThread({ platform: "lark", workspace: "", chat: "c", root: "r" })).toThrow()
    expect(isThreadRef("a:b:c:d")).toBe(true)
    expect(isThreadRef(42)).toBe(false)
  })

  test("user keys", () => {
    expect(userKey({ platform: "lark", userId: "ou_abc" })).toBe("lark:ou_abc")
  })
})
