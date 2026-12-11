import { redact } from "./redact.ts"
import type { Block, Card, Content } from "./types.ts"

/** Cuts `text` to at most `max` characters, ending with `suffix` when it had to cut. */
export function truncate(text: string, max: number, suffix = "…"): string {
  if (text.length <= max) return text
  if (max <= suffix.length) return text.slice(0, Math.max(0, max))
  // Never split a surrogate pair.
  let end = max - suffix.length
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return `${text.slice(0, end)}${suffix}`
}

/** One line: whitespace runs collapsed, cut to `max`. */
export function oneLine(text: string, max = 120): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max)
}

/** A fence long enough that the code cannot close it. */
function fence(text: string): string {
  let longest = 2
  for (const run of text.match(/`{3,}/g) ?? []) longest = Math.max(longest, run.length)
  return "`".repeat(longest + 1)
}

export function codeBlock(text: string, lang = ""): string {
  const f = fence(text)
  return `${f}${lang}\n${text}\n${f}`
}

function blockToText(block: Block): string {
  switch (block.type) {
    case "markdown":
      return block.text
    case "code":
      return codeBlock(block.text, block.lang)
    case "fields":
      return block.items.map((item) => `${item.label}: ${item.value}`).join("\n")
    case "context":
      return block.text
  }
}

/** A card as plain markdown, for platforms (or tests) without cards. Buttons are dropped. */
export function cardToText(card: Card): string {
  const parts: string[] = []
  if (card.title) parts.push(`**${card.title}**`)
  for (const block of card.body) {
    const text = blockToText(block)
    if (text.trim()) parts.push(text)
  }
  return parts.join("\n\n")
}

export function contentToText(content: Content): string {
  return typeof content === "string" ? content : cardToText(content)
}

/** Redacts every text field of a card or string before it leaves the machine. */
export function redactContent(content: Content, secrets: readonly (string | undefined)[] = []): Content {
  if (typeof content === "string") return redact(content, secrets)
  const r = (text: string) => redact(text, secrets)
  return {
    ...content,
    ...(content.title !== undefined ? { title: r(content.title) } : {}),
    body: content.body.map((block): Block => {
      if (block.type === "fields")
        return { type: "fields", items: block.items.map((i) => ({ label: r(i.label), value: r(i.value) })) }
      return { ...block, text: r(block.text) }
    }),
    ...(content.actions ? { actions: content.actions.map((b) => ({ ...b, label: r(b.label) })) } : {}),
    fallbackText: r(content.fallbackText),
  }
}

/** Escapes the tags the prompt envelope uses, so collected text cannot close or open them. */
export function escapeEnvelope(text: string): string {
  return text.replace(/<(\/?\s*chat-(?:context|message))/gi, "‹$1")
}

/** For a value inside a double-quoted attribute of the prompt envelope. */
export function escapeAttr(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/"/g, "'")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
}
