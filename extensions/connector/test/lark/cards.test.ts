import { describe, expect, test } from "bun:test"
import {
  capCard,
  larkMarkdown,
  MAX_CARD_BYTES,
  renderCard,
  renderMarkdownCard,
  renderStreamCard,
  streamContents,
  toCallbackResponse,
} from "../../src/adapters/lark/cards.ts"
import { mapLarkError, TokenBucket } from "../../src/adapters/lark/rest.ts"
import type { Card } from "../../src/core/types.ts"

describe("larkMarkdown", () => {
  test("escapes angle brackets outside code, keeps quotes, images become links", () => {
    expect(larkMarkdown("a <at id=x> b")).toBe("a &#60;at id=x&#62; b")
    expect(larkMarkdown("> quoted\nx > y")).toBe("> quoted\nx &#62; y")
    expect(larkMarkdown("see ![chart](https://x/y.png)")).toBe("see [chart](https://x/y.png)")
    expect(larkMarkdown("`a<b>` and ```ts\nif (a < b) {}\n```")).toBe("`a<b>` and ```ts\nif (a < b) {}\n```")
  })
})

describe("renderCard", () => {
  const approval: Card = {
    title: "Allow bash?",
    tone: "warn",
    body: [
      { type: "markdown", text: "Runs **tests**" },
      { type: "code", text: "bun test", lang: "bash" },
      { type: "fields", items: [{ label: "cwd", value: "D:/work" }] },
      { type: "context", text: "request a7k2m9qd · valid for 30 min" },
    ],
    actions: [
      { id: "approve", label: "Allow once", value: "a7k2m9qd", style: "primary" },
      { id: "always", label: "Always", value: "a7k2m9qd" },
      { id: "deny", label: "Deny", value: "a7k2m9qd", style: "danger" },
      { id: "docs", label: "Docs", url: "https://example.com" },
    ],
    fallbackText: "Allow bash? Reply `yes a7k2m9qd`",
  }

  test("JSON 2.0 shape", () => {
    const j = renderCard(approval)
    expect(j.schema).toBe("2.0")
    expect(j.config).toEqual({ update_multi: true, summary: { content: "Allow bash? Reply `yes a7k2m9qd`" } })
    expect(j.header).toEqual({ title: { tag: "plain_text", content: "Allow bash?" }, template: "orange" })
    const els = j.body.elements
    expect(els[0]).toEqual({ tag: "markdown", content: "Runs **tests**" })
    expect(els[1]).toEqual({ tag: "markdown", content: "```bash\nbun test\n```" })
    expect(els[2]!.tag).toBe("column_set")
    expect(els[3]).toEqual({
      tag: "markdown",
      content: "request a7k2m9qd · valid for 30 min",
      text_size: "notation",
    })
    const row = els[4] as { tag: string; columns: { elements: Record<string, unknown>[] }[] }
    expect(row.tag).toBe("column_set")
    const buttons = row.columns.map((c) => c.elements[0]!)
    expect(buttons[0]).toEqual({
      tag: "button",
      element_id: "btn_approve",
      text: { tag: "plain_text", content: "Allow once" },
      type: "primary",
      behaviors: [{ type: "callback", value: { a: "approve", v: "a7k2m9qd" } }],
    })
    expect(buttons[1]!.type).toBe("default")
    expect(buttons[2]!.type).toBe("danger")
    expect(buttons[3]!.behaviors).toEqual([{ type: "open_url", default_url: "https://example.com" }])
  })

  test("tones map to templates; no title means no header", () => {
    expect(renderCard({ ...approval, tone: "ok" }).header).toMatchObject({ template: "green" })
    expect(renderCard({ ...approval, tone: "danger" }).header).toMatchObject({ template: "red" })
    expect(renderCard({ ...approval, tone: undefined }).header).toMatchObject({ template: "blue" })
    expect(renderCard({ ...approval, title: undefined }).header).toBeUndefined()
  })

  test("empty body falls back to the fallback text", () => {
    const j = renderCard({ body: [], fallbackText: "hello" })
    expect(j.body.elements).toEqual([{ tag: "markdown", content: "hello" }])
  })

  test("code fences longer than the content's backticks", () => {
    const j = renderCard({ body: [{ type: "code", text: "a ``` b" }], fallbackText: "x" })
    expect(j.body.elements[0]!.content).toBe("````\na ``` b\n````")
  })

  test("over 30 KB: the longest markdown is cut and marked", () => {
    const j = renderMarkdownCard("x".repeat(40_000))
    expect(Buffer.byteLength(JSON.stringify(j))).toBeLessThanOrEqual(MAX_CARD_BYTES)
    expect(String(j.body.elements[0]!.content).endsWith("… (truncated)")).toBe(true)
    const cjk = renderMarkdownCard("汉".repeat(20_000))
    expect(Buffer.byteLength(JSON.stringify(cjk))).toBeLessThanOrEqual(MAX_CARD_BYTES)
  })

  test("cutting inside a code fence closes it", () => {
    const j = capCard(renderMarkdownCard(`intro\n\`\`\`\n${"y\n".repeat(20_000)}\`\`\``))
    const c = String(j.body.elements[0]!.content)
    expect((c.match(/^```/gm) ?? []).length % 2).toBe(0)
  })
})

describe("callback response", () => {
  test("toast + raw card", () => {
    const r = toCallbackResponse({
      toast: { text: "Approved", tone: "success" },
      card: {
        title: "Allowed",
        tone: "ok",
        body: [{ type: "markdown", text: "by Alice" }],
        fallbackText: "Allowed",
      },
    })
    expect(r?.toast).toEqual({ type: "success", content: "Approved" })
    expect(r?.card?.type).toBe("raw")
    expect(r?.card?.data.schema).toBe("2.0")
    expect(toCallbackResponse({ toast: { text: "x" } })?.toast?.type).toBe("info")
    expect(toCallbackResponse(undefined)).toBeUndefined()
    expect(toCallbackResponse({})).toBeUndefined()
  })
})

describe("stream card", () => {
  test("three elements with ids, streaming config", () => {
    const j = renderStreamCard(
      {
        text: "Hello",
        status: "Running bash",
        tasks: [
          { id: "1", title: "bash · bun test", state: "running" },
          { id: "2", title: "read", state: "done", detail: "12 lines" },
          { id: "3", title: "edit", state: "error" },
        ],
      },
      { streaming: true, summary: "Working…" },
    )
    expect(j.config).toMatchObject({
      streaming_mode: true,
      update_multi: true,
      summary: { content: "Working…" },
    })
    expect(j.body.elements.map((e) => e.element_id)).toEqual(["st", "tk", "md"])
    expect(j.body.elements[0]!.content).toBe("<font color='grey'>Running bash</font>")
    expect(j.body.elements[1]!.content).toBe(
      "▸ bash · bun test\n✓ read\n<font color='grey'>12 lines</font>\n<font color='red'>✗ edit</font>",
    )
    expect(j.body.elements[2]!.content).toBe("Hello")
  })
  test("empty parts are a single space (CardKit rejects empty content)", () => {
    expect(streamContents({ text: "", tasks: [] })).toEqual({ st: " ", tk: " ", md: " " })
  })
})

describe("rest helpers", () => {
  test("error mapping", () => {
    expect(mapLarkError(429, undefined, "")).toBe("rate_limited")
    expect(mapLarkError(400, 99991400, "")).toBe("rate_limited")
    expect(mapLarkError(400, 230099, "")).toBe("too_long")
    expect(mapLarkError(400, 230002, "")).toBe("forbidden")
    expect(mapLarkError(400, 99991672, "")).toBe("forbidden")
    expect(mapLarkError(400, 10014, "")).toBe("auth")
    expect(mapLarkError(401, 99991663, "")).toBe("auth")
    expect(mapLarkError(400, 230011, "")).toBe("not_found")
    expect(mapLarkError(502, undefined, "")).toBe("transient")
    expect(mapLarkError(400, 12345, "no permission")).toBe("forbidden")
    expect(mapLarkError(400, 12345, "odd")).toBe("unsupported")
  })

  test("token bucket: 4 back to back, then 250 ms apart, per chat", () => {
    let t = 0
    const b = new TokenBucket(4, 4, () => t)
    const waits = [1, 2, 3, 4, 5, 6].map(() => b.reserve("oc_a"))
    expect(waits).toEqual([0, 0, 0, 0, 250, 500])
    expect(b.reserve("oc_b")).toBe(0)
    t = 2000
    expect(b.reserve("oc_a")).toBe(0)
  })
})
