import { expect, test } from "bun:test"
import type { UiNode } from "@amira/api"
import { createQrView, type QrViewData, qrViewUi } from "../../src/ui/qr-view.ts"
import { isDarkTheme } from "../../src/ui/theme.ts"
import { FakeView, fakeRenderQr, findNode, textOf } from "./helpers.ts"

const URL = "https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk"

function data(over: Partial<QrViewData> = {}): QrViewData {
  return {
    brand: "feishu",
    phase: "waiting",
    start: { deviceCode: "d", userCode: "ABCD-EFGH", url: URL, expiresAt: 3_552_000, intervalMs: 5000 },
    dark: true,
    invert: false,
    linkOnly: false,
    asciiOnly: false,
    renderQr: fakeRenderQr,
    ...over,
  }
}

const ctx = (width: number, height: number, refresh: number[] = []) => ({
  width,
  height,
  now: 0,
  requestRefresh: (ms: number) => refresh.push(ms),
  glyphs: {
    rule: "─",
    separator: "·",
    more: "…",
    treePipe: "│",
    error: "✗",
    interrupted: "!",
    statusStopped: "‖",
  },
})

const qrText = (node: UiNode) =>
  findNode(
    node,
    (n) =>
      n.type === "text" &&
      n.lines.some((l) => "parts" in l && l.parts.some((p) => "text" in p && p.text.includes("█"))),
  )

test("a roomy screen shows the code (no id, so no focus column), the full link, the user code and a countdown", () => {
  const refresh: number[] = []
  const node = qrViewUi(data(), ctx(100, 40, refresh))
  expect(node.type).toBe("box")
  if (node.type === "box") expect(node.title).toBe("Scan with Feishu to create the Amira bot")
  const code = qrText(node)
  expect(code).toBeDefined()
  expect(code && code.type === "text" && code.id).toBeUndefined()
  const text = textOf(node)
  expect(text).toContain("Or open this link:")
  expect(text).toContain(URL)
  expect(text).toContain("Code: ABCD-EFGH")
  expect(text).toContain("expires in 59:12")
  expect(refresh).toEqual([1000])
})

test("the code is centred in the box", () => {
  const node = qrViewUi(data(), ctx(100, 40))
  const code = qrText(node)
  const first = code?.type === "text" ? code.lines[0] : undefined
  const line = first && "parts" in first ? (first.parts[0] as { text: string }).text : ""
  const pad = line.length - line.trimStart().length
  expect(pad).toBe(Math.floor((98 - line.trim().length) / 2))
})

test("too small: says how large the terminal must be, and still shows the link", () => {
  const node = qrViewUi(data(), ctx(30, 12))
  expect(qrText(node)).toBeUndefined()
  const text = textOf(node)
  expect(text).toMatch(/Enlarge the terminal to \d+×\d+ for the QR code, or press o to open the link/)
  expect(text).toContain("Or open this link:")
  expect(text).toContain(URL)
})

test("link only (a), ASCII glyph themes and inversion change the drawing", () => {
  expect(qrText(qrViewUi(data({ linkOnly: true }), ctx(100, 40)))).toBeUndefined()
  expect(textOf(qrViewUi(data({ linkOnly: true }), ctx(100, 40)))).toContain("QR code hidden")
  const ascii = qrViewUi(data(), { ...ctx(100, 60), glyphs: { ...ctx(1, 1).glyphs, rule: "-" } })
  expect(textOf(ascii)).toContain("##")
  expect(textOf(ascii)).not.toContain("█")
  expect(textOf(qrViewUi(data({ invert: true }), ctx(100, 40)))).toContain("▀")
  expect(textOf(qrViewUi(data({ dark: false }), ctx(100, 40)))).toContain("▀")
})

test("phases: requesting, checking, done, expired, error", () => {
  expect(textOf(qrViewUi(data({ phase: "requesting", start: undefined }), ctx(100, 40)))).toContain(
    "Requesting a code",
  )
  expect(textOf(qrViewUi(data({ phase: "checking" }), ctx(100, 40)))).toContain(
    "Authorised — checking the bot",
  )
  const done = qrViewUi(data({ phase: "done", botName: "Amira" }), ctx(100, 40))
  expect(textOf(done)).toContain("✓ App created: Amira")
  expect(qrText(done)).toBeUndefined()
  expect(textOf(qrViewUi(data({ phase: "expired" }), ctx(100, 40)))).toContain(
    "press r".replace("press", "Press"),
  )
  expect(textOf(qrViewUi(data({ phase: "error", message: "network down" }), ctx(100, 40)))).toContain(
    "network down",
  )
  expect(textOf(qrViewUi(data({ brand: "lark" }), ctx(100, 40)))).toContain("Scan with Lark")
})

test("the view hands keys and lifecycle to the controller", () => {
  const seen: string[] = []
  const view = createQrView()
  const d = data({
    controller: {
      opened: () => seen.push("open"),
      key: (k) => seen.push(k),
      closed: () => seen.push("closed"),
    },
  })
  const v = new FakeView()
  view.onOpen?.(d, v)
  view.onEvent?.({ type: "key", key: "o" }, d, v)
  view.onClose?.(d)
  expect(seen).toEqual(["open", "o", "closed"])
  expect(view.keys?.map((k) => k.key)).toEqual(["o", "c", "v", "a", "r"])
})

test("theme: light only when settings say so; auto and unknown are dark", () => {
  expect(isDarkTheme(undefined)).toBe(true)
  expect(isDarkTheme({ theme: "auto" })).toBe(true)
  expect(isDarkTheme({ themeVariant: "light" })).toBe(false)
  expect(isDarkTheme({ theme: "light" })).toBe(false)
  expect(isDarkTheme({ theme: "amber-light" })).toBe(false)
  expect(isDarkTheme({ theme: "light", themeVariant: "dark" })).toBe(true)
  expect(isDarkTheme({ theme: "light" }, { dark: true })).toBe(true)
})

// The real renderer with the group-message addon (the default choice): a v8-v9 code, 27 lines tall.
const ADDON_URL =
  "https://open.feishu.cn/page/launcher?user_code=QWER-TYUI&from=sdk&tp=sdk&source=node-sdk%2Famira&addons=H4sIAAAAAAAACqtWKk7OL0gtVrKqVipJzUvMK1GyilbKzLXKTS0uTkxP1Usvyi8tiM8tTleKra0FAOm7f1cuAAAA"

test("a wide but short view puts the real code beside the text instead of dropping it", async () => {
  const { renderQr } = await import("../../src/qr/render.ts")
  const d = data({ renderQr, start: { ...data().start!, url: ADDON_URL } })
  // 110×40 terminal: the fullscreen view gets about 108×36.
  const node = qrViewUi(d, ctx(108, 36))
  const code = qrText(node)
  expect(code).toBeDefined()
  const row = findNode(node, (n) => n.type === "row" && n.children.some((c) => c.node === code))
  expect(row).toBeDefined()
  expect(textOf(node)).toContain("Code: ABCD-EFGH")
  // Roomy: stacked, as before.
  const tall = qrViewUi(d, ctx(108, 50))
  expect(
    findNode(tall, (n) => n.type === "row" && n.children.some((c) => c.node === qrText(tall))),
  ).toBeUndefined()
  // Too short either way: only the link, with a size that would fit.
  const short = qrViewUi(d, ctx(118, 24))
  expect(qrText(short)).toBeUndefined()
  const m = textOf(short).match(/Enlarge the terminal to (\d+)×(\d+)/)
  expect(m).not.toBeNull()
  expect(Number(m![2])).toBeGreaterThan(30)
  expect(textOf(short)).toContain(ADDON_URL.slice(0, 40))
})
