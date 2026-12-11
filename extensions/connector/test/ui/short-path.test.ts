import { expect, test } from "bun:test"
import { shortPath } from "../../src/ui/manage-view.ts"

test("long workspace paths are shortened from the left so thread titles stay visible", () => {
  expect(shortPath("D:/dev/project")).toBe("D:/dev/project")
  expect(shortPath("C:\\Users\\me\\AppData\\Local\\Temp\\some-long-session-dir\\cwd")).toBe(
    "…\\Temp\\some-long-session-dir\\cwd",
  )
  expect(shortPath("/home/me/work/a/b/c/repositories/amira-extensions")).toBe(
    "…/repositories/amira-extensions",
  )
  const long = shortPath(`/x/${"y".repeat(60)}`)
  expect(long.length).toBe(32)
  expect(long.startsWith("…")).toBe(true)
})
