import { expect, test } from "bun:test"
import { readConfig } from "../../src/hub/store.ts"
import { ConnectorControl } from "../../src/ui/control.ts"
import { configure, sandbox } from "../hub/helpers.ts"

test("with the hub stopped, an expired pairing request cannot be approved or denied", async () => {
  const h = sandbox()
  try {
    const now = Date.now()
    configure(h.home, h.cwd, (c) => {
      c.pending = [
        { code: "111111", user: "lark:ou_old", at: now - 3 * 24 * 60 * 60_000 },
        { code: "222222", user: "lark:ou_new", name: "New", at: now - 60_000 },
      ]
    })
    const control = new ConnectorControl({
      home: h.home,
      cwd: h.cwd,
      run: async () => {
        throw new Error("no commands in this test")
      },
      probe: async () => ({ kind: "dead" }),
    })
    await expect(control.approvePair("111111", false)).rejects.toThrow("No pending pairing request")
    await expect(control.denyPair("111111")).rejects.toThrow("No pending pairing request")
    expect(readConfig(h.home)!.allowFrom).not.toContain("lark:ou_old")
    expect((await control.approvePair("222222", false)).user).toBe("lark:ou_new")
    expect(readConfig(h.home)!.allowFrom).toContain("lark:ou_new")
  } finally {
    h.cleanup()
  }
})
