/**
 * Card → Feishu card JSON 2.0 (spec §12.3), plus the markdown subset conversion (§9).
 *
 * Every outgoing message is an interactive card, plain markdown included, so markdown renders the
 * same way everywhere and every message can be edited with one call (im/v1/messages PATCH).
 */
import type { ActionReply, Block, Button, Card, Content, StreamTask, StreamView } from "../../core/types.ts"

export type LarkCardJson = Record<string, unknown> & { schema: "2.0"; body: { elements: LarkElement[] } }
export type LarkElement = Record<string, unknown> & { tag: string }

/** Card JSON limit is 30 KB; stay a little under it. */
export const MAX_CARD_BYTES = 30 * 1024 - 512
export const TRUNCATED = "\n\n… (truncated)"

const TEMPLATE: Record<NonNullable<Card["tone"]>, string> = {
  info: "blue",
  ok: "green",
  warn: "orange",
  danger: "red",
}

const BUTTON_TYPE: Record<NonNullable<Button["style"]>, string> = {
  primary: "primary",
  danger: "danger",
  default: "default",
}

/** Line-aware angle bracket handling: keep leading "> " quote markers, escape every other ">". */
function escapeGt(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const q = line.match(/^(\s*(?:>\s?)+)/)
      const head = q ? q[1]! : ""
      return head + line.slice(head.length).replace(/>/g, "&#62;")
    })
    .join("\n")
}

/**
 * Standard markdown → Feishu card markdown. Feishu reads `<…>` as its own tags (<at>, <font>, …) and
 * images need uploaded image keys, so outside code: images become links, `<` is escaped and `>` is
 * escaped except as a leading quote marker.
 */
export function larkMarkdown(md: string): string {
  const parts = md.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part
      const noImages = part.replace(
        /!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g,
        (_m, alt: string, url: string) => `[${alt || "image"}](${url})`,
      )
      return escapeGt(noImages.replace(/</g, "&#60;"))
    })
    .join("")
}

function markdownEl(content: string, extra: Record<string, unknown> = {}): LarkElement {
  return { tag: "markdown", content: content || " ", ...extra }
}

function fence(text: string, lang?: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))
  const ticks = "`".repeat(longest + 1)
  return `${ticks}${lang ?? ""}\n${text}\n${ticks}`
}

export function blockToElements(block: Block): LarkElement[] {
  switch (block.type) {
    case "markdown":
      return [markdownEl(larkMarkdown(block.text))]
    case "code":
      return [markdownEl(fence(block.text, block.lang))]
    case "context":
      return [markdownEl(larkMarkdown(block.text), { text_size: "notation" })]
    case "fields":
      return block.items.map((item) => ({
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "default",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [markdownEl(`**${larkMarkdown(item.label)}**`)],
          },
          { tag: "column", width: "weighted", weight: 3, elements: [markdownEl(larkMarkdown(item.value))] },
        ],
      }))
  }
}

export function buttonElement(b: Button): LarkElement {
  const behaviors = b.url
    ? [{ type: "open_url", default_url: b.url }]
    : [{ type: "callback", value: b.value === undefined ? { a: b.id } : { a: b.id, v: b.value } }]
  return {
    tag: "button",
    element_id: elementId("btn", b.id),
    text: { tag: "plain_text", content: b.label },
    type: BUTTON_TYPE[b.style ?? "default"],
    behaviors,
  }
}

/** element_id: starts with a letter, letters/digits/underscore, ≤ 20 chars, unique in the card. */
function elementId(prefix: string, id: string): string {
  const clean = id.replace(/[^A-Za-z0-9_]/g, "_")
  return `${prefix}_${clean}`.slice(0, 20)
}

function buttonRow(buttons: Button[]): LarkElement {
  return {
    tag: "column_set",
    flex_mode: "flow",
    horizontal_spacing: "small",
    columns: buttons.map((b) => ({ tag: "column", width: "auto", elements: [buttonElement(b)] })),
  }
}

function summaryOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 100)
}

export function renderCard(card: Card): LarkCardJson {
  const elements: LarkElement[] = card.body.flatMap(blockToElements)
  if (card.actions?.length) {
    // Unique element ids per card
    const seen = new Set<string>()
    const buttons = card.actions.filter((b) => {
      const id = elementId("btn", b.id)
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
    elements.push(buttonRow(buttons))
  }
  if (!elements.length) elements.push(markdownEl(larkMarkdown(card.fallbackText)))
  const json: LarkCardJson = {
    schema: "2.0",
    config: { update_multi: true, summary: { content: summaryOf(card.fallbackText) } },
    body: { elements },
  }
  if (card.title) {
    json.header = {
      title: { tag: "plain_text", content: card.title },
      template: TEMPLATE[card.tone ?? "info"],
    }
  }
  return capCard(json)
}

export function renderMarkdownCard(markdown: string): LarkCardJson {
  return capCard({
    schema: "2.0",
    config: { update_multi: true, summary: { content: summaryOf(markdown) } },
    body: { elements: [markdownEl(larkMarkdown(markdown))] },
  })
}

export function renderContent(content: Content): LarkCardJson {
  return typeof content === "string" ? renderMarkdownCard(content) : renderCard(content)
}

function byteLength(json: unknown): number {
  return Buffer.byteLength(JSON.stringify(json))
}

/** Markdown elements, including those nested in columns. */
function markdownElements(elements: LarkElement[]): LarkElement[] {
  const out: LarkElement[] = []
  for (const el of elements) {
    if (el.tag === "markdown") out.push(el)
    const cols = el.columns as { elements?: LarkElement[] }[] | undefined
    if (cols) for (const c of cols) out.push(...markdownElements(c.elements ?? []))
  }
  return out
}

/** Cut the longest markdown elements until the card fits in MAX_CARD_BYTES. */
export function capCard<T extends LarkCardJson>(json: T, max = MAX_CARD_BYTES): T {
  for (let i = 0; i < 20; i++) {
    const over = byteLength(json) - max
    if (over <= 0) return json
    const els = markdownElements(json.body.elements)
    const longest = els.reduce<LarkElement | undefined>(
      (a, b) => (!a || String(b.content).length > String(a.content).length ? b : a),
      undefined,
    )
    if (!longest) return json
    const text = String(longest.content)
    // Bytes vs chars: CJK is 3 bytes per char; cut by an estimate and loop.
    const ratio = Math.max(1, Buffer.byteLength(text) / Math.max(1, text.length))
    const keep = Math.max(0, text.length - Math.ceil((over + TRUNCATED.length * 3 + 64) / ratio))
    longest.content = closeFence(text.slice(0, keep)) + TRUNCATED
  }
  return json
}

/** If cutting left an open ``` fence, close it so the rest of the card is not swallowed. */
function closeFence(text: string): string {
  const opens = text.match(/^```/gm)?.length ?? 0
  return opens % 2 === 1 ? `${text}\n\`\`\`` : text
}

// ---------- callback response ----------

export interface LarkCallbackResponse {
  toast?: { type: "info" | "success" | "warning" | "error"; content: string }
  card?: { type: "raw"; data: LarkCardJson }
}

/** ActionReply → card.action.trigger response body (spec §12.1; raw card format unverified live). */
export function toCallbackResponse(reply: ActionReply | undefined): LarkCallbackResponse | undefined {
  if (!reply || (!reply.toast && !reply.card)) return undefined
  const out: LarkCallbackResponse = {}
  if (reply.toast) out.toast = { type: reply.toast.tone ?? "info", content: reply.toast.text }
  if (reply.card) out.card = { type: "raw", data: renderCard(reply.card) }
  return out
}

// ---------- streaming card ----------

export const STREAM_ELEMENTS = { status: "st", tasks: "tk", text: "md" } as const

const TASK_ICON: Record<StreamTask["state"], string> = { running: "▸", done: "✓", error: "✗" }

export function streamStatusContent(view: StreamView): string {
  return view.status ? `<font color='grey'>${larkMarkdown(view.status).replace(/\n/g, " ")}</font>` : " "
}

export function streamTasksContent(view: StreamView): string {
  if (!view.tasks.length) return " "
  return view.tasks
    .map((t) => {
      const head = `${TASK_ICON[t.state]} ${larkMarkdown(t.title).replace(/\n/g, " ")}`
      const line = t.state === "error" ? `<font color='red'>${head}</font>` : head
      return t.detail
        ? `${line}\n<font color='grey'>${larkMarkdown(t.detail).replace(/\n/g, " ")}</font>`
        : line
    })
    .join("\n")
}

export function streamTextContent(view: StreamView): string {
  return view.text ? larkMarkdown(view.text) : " "
}

/** The three element contents, keyed by element id. */
export function streamContents(view: StreamView): Record<string, string> {
  return {
    [STREAM_ELEMENTS.status]: streamStatusContent(view),
    [STREAM_ELEMENTS.tasks]: streamTasksContent(view),
    [STREAM_ELEMENTS.text]: streamTextContent(view),
  }
}

export interface StreamCardOptions {
  streaming: boolean
  summary?: string
  header?: { title: string; tone: NonNullable<Card["tone"]> }
}

/** Streaming card skeleton (CardKit) and the same layout as a plain card (patch fallback). */
export function renderStreamCard(view: StreamView, opts: StreamCardOptions): LarkCardJson {
  const c = streamContents(view)
  const config: Record<string, unknown> = { update_multi: true }
  if (opts.streaming) {
    config.streaming_mode = true
    config.streaming_config = {
      print_frequency_ms: { default: 50 },
      print_step: { default: 2 },
      print_strategy: "fast",
    }
  }
  if (opts.summary) config.summary = { content: opts.summary }
  const json: LarkCardJson = {
    schema: "2.0",
    config,
    body: {
      elements: [
        markdownEl(c[STREAM_ELEMENTS.status]!, { element_id: STREAM_ELEMENTS.status, text_size: "notation" }),
        markdownEl(c[STREAM_ELEMENTS.tasks]!, { element_id: STREAM_ELEMENTS.tasks, text_size: "notation" }),
        markdownEl(c[STREAM_ELEMENTS.text]!, { element_id: STREAM_ELEMENTS.text }),
      ],
    },
  }
  if (opts.header)
    json.header = {
      title: { tag: "plain_text", content: opts.header.title },
      template: TEMPLATE[opts.header.tone],
    }
  return json
}
