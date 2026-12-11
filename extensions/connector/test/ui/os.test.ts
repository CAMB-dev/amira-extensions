import { expect, test } from "bun:test"
import { openUrl, openUrlArgv } from "../../src/ui/os.ts"

test("a link opens through a detached spawn of the platform opener, not a contained command", async () => {
  const seen: string[][] = []
  const ok = await openUrl("https://open.feishu.cn/page/launcher?user_code=A&from=sdk", async (argv) => {
    seen.push(argv)
    return 0
  })
  expect(ok).toBe(true)
  expect(seen).toEqual([openUrlArgv("https://open.feishu.cn/page/launcher?user_code=A&from=sdk")])
})

test("an opener still running after the wait counts as opened; a failure does not", async () => {
  expect(await openUrl("https://example.com", async () => null)).toBe(true)
  expect(await openUrl("https://example.com", async () => 1)).toBe(false)
  expect(
    await openUrl("https://example.com", async () => {
      throw new Error("ENOENT")
    }),
  ).toBe(false)
})

test("only http(s) links are opened", async () => {
  let called = false
  expect(
    await openUrl("file:///C:/Windows/System32/calc.exe", async () => {
      called = true
      return 0
    }),
  ).toBe(false)
  expect(called).toBe(false)
})

test("Windows uses rundll32 with the link as one argument, never a shell", () => {
  const url = "https://x.test/?a=1&b=^2"
  expect(openUrlArgv(url, "win32")).toEqual(["rundll32.exe", "url.dll,FileProtocolHandler", url])
})
