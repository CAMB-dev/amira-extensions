import { expect, test } from "bun:test"
import { diffPatch } from "../../src/hub/config-ops.ts"
import { mergePatch } from "../../src/hub/store.ts"

test("diffPatch + mergePatch round-trip, including deleted keys and replaced arrays", () => {
  const before = {
    a: 1,
    chats: { x: { cwd: "/a", policy: { mode: "respond" } }, y: { muted: true } },
    list: [1, 2],
    owner: "u",
  }
  const after = { a: 1, chats: { x: { cwd: "/b", policy: { mode: "respond" } } }, list: [2] }
  const patch = diffPatch(before, after)
  expect(patch).toEqual({ chats: { x: { cwd: "/b" }, y: null }, list: [2], owner: null })
  expect(mergePatch<unknown>(before, patch)).toEqual(after)
})
