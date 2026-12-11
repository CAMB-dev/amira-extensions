import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { HubLog, redactText } from "../../src/hub/log.ts"
import { sandbox } from "./helpers.ts"

test("redactText masks known secrets and credential shapes, and strips bidi controls", () => {
  const out = redactText(
    'appSecret=abcdefgh123 Bearer abc.def.ghi-123456 sk-live_1234567890 "tenant_access_token":"t-g104xyz" t-g1044bqWMWBKZRYTE4WSUJFLLGLCSYV5ZU6OK3XO ‮evil',
    ["my-literal-secret"],
  )
  expect(out).not.toContain("abcdefgh123")
  expect(out).not.toContain("abc.def.ghi")
  expect(out).not.toContain("sk-live_1234567890")
  expect(out).not.toContain("t-g104xyz")
  expect(out).not.toContain("t-g1044bq")
  expect(out).not.toContain("‮")
  expect(redactText("value my-literal-secret here", ["my-literal-secret"])).toBe("value [redacted] here")
  expect(redactText(`ipc ${"a".repeat(64)}`)).toBe("ipc [redacted]")
})

test("hub.log is JSONL, drops chat text unless debug, and redacts injected secrets", () => {
  const h = sandbox()
  try {
    const file = path.join(h.home, "hub.log")
    const entries: string[] = []
    const log = new HubLog({
      file,
      secrets: () => ["SECRET-VALUE-1"],
      onEntry: (_l, t) => entries.push(t),
      now: () => 5,
    })
    log.info("router", "message in", { text: "please rm -rf build", msgId: "om_1", note: "SECRET-VALUE-1" })
    log.log("debug", "x", "hidden")
    const lines = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
    expect(lines).toEqual([
      {
        at: 5,
        level: "info",
        scope: "router",
        msg: "message in",
        textLength: 19,
        msgId: "om_1",
        note: "[redacted]",
      },
    ])
    expect(entries).toEqual(["router: message in"])
    const debug = new HubLog({ file, debug: true })
    debug.info("router", "message in", { text: "visible" })
    expect(readFileSync(file, "utf8")).toContain('"text":"visible"')
  } finally {
    h.cleanup()
  }
})

test("rotates at the size cap and keeps three old files", () => {
  const h = sandbox()
  try {
    const file = path.join(h.home, "hub.log")
    const log = new HubLog({ file, maxBytes: 200, keep: 3 })
    for (let i = 0; i < 40; i++) log.info("s", `message number ${i} ${"x".repeat(40)}`)
    expect(existsSync(`${file}.1`)).toBe(true)
    expect(existsSync(`${file}.3`)).toBe(true)
    expect(existsSync(`${file}.4`)).toBe(false)
    expect(readFileSync(file, "utf8")).toContain("message number 39")
  } finally {
    h.cleanup()
  }
})
