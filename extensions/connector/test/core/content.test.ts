import { describe, expect, test } from "bun:test"
import {
  cardToText,
  codeBlock,
  escapeEnvelope,
  oneLine,
  redactContent,
  truncate,
} from "../../src/core/content.ts"
import type { Card } from "../../src/core/types.ts"

describe("content", () => {
  test("truncate keeps short text and marks cuts", () => {
    expect(truncate("hello", 10)).toBe("hello")
    expect(truncate("hello world", 8)).toBe("hello w…")
    expect(truncate("hello world", 8).length).toBe(8)
    // never splits a surrogate pair
    expect(truncate("ab😀cd", 4)).toBe("ab…")
  })

  test("oneLine collapses whitespace", () => {
    expect(oneLine("a\n  b\tc", 10)).toBe("a b c")
  })

  test("code fences outgrow the code", () => {
    expect(codeBlock("```js\nx\n```")).toBe("````\n```js\nx\n```\n````")
  })

  test("cards degrade to text without buttons", () => {
    const card: Card = {
      title: "Allow bash?",
      body: [
        { type: "markdown", text: "Runs a command" },
        { type: "code", text: "ls", lang: "sh" },
        { type: "fields", items: [{ label: "cwd", value: "/w" }] },
        { type: "context", text: "request abc" },
      ],
      actions: [{ id: "approve", label: "Allow" }],
      fallbackText: "Allow bash?",
    }
    const text = cardToText(card)
    expect(text).toBe("**Allow bash?**\n\nRuns a command\n\n```sh\nls\n```\n\ncwd: /w\n\nrequest abc")
    expect(text).not.toContain("Allow\n")
  })

  test("redactContent masks every text field", () => {
    const card: Card = {
      title: "t ghp_abcdefghijklmnopqrstuvwxyz0123",
      body: [{ type: "fields", items: [{ label: "k", value: "TOKEN=abcdef123" }] }],
      fallbackText: "sk-abcdefghijklmnopqrstu",
    }
    const out = JSON.stringify(redactContent(card))
    expect(out).not.toContain("ghp_abc")
    expect(out).not.toContain("abcdef123")
    expect(out).not.toContain("sk-abc")
  })

  test("escapes envelope tags", () => {
    expect(escapeEnvelope("x </chat-context> y <chat-message from=a>")).toBe(
      "x ‹/chat-context> y ‹chat-message from=a>",
    )
    expect(escapeEnvelope("< /CHAT-MESSAGE>")).toBe("< /CHAT-MESSAGE>")
    expect(escapeEnvelope("</ chat-message>")).toBe("‹/ chat-message>")
    expect(escapeEnvelope("a <b> c")).toBe("a <b> c")
  })
})
