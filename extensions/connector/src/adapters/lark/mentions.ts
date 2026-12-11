/**
 * Text and @mention parsing for im.message.receive_v1 (schema 2.0), without the SDK's LarkChannel.
 * Mirrors node-sdk 1.77.0 extractMentions / resolveMentions (from the spike's lib/mentions.ts).
 *
 * message.content is a JSON string: {"text":"@_user_1 hi"} for text, {title, content:[[…]]} (or a
 * per-locale wrapper {zh_cn:{…}}) for post. message.mentions[] maps the "@_user_N" placeholders to
 * {id:{open_id}, name}. "@_all" (everyone) has no id and never counts as mentioning the bot.
 */

export interface RawMention {
  key: string
  id?: { open_id?: string; union_id?: string; user_id?: string }
  name?: string
  tenant_key?: string
}

export interface RawMessage {
  message_id: string
  root_id?: string
  parent_id?: string
  thread_id?: string
  chat_id: string
  chat_type: string
  message_type: string
  content: string
  mentions?: RawMention[]
  create_time?: string
}

export interface ParsedText {
  /** Placeholders replaced with "@Name", mentions of the bot removed, whitespace tidied. */
  text: string
  mentionsBot: boolean
  mentionAll: boolean
  mentions: { key: string; openId?: string; name?: string; isBot: boolean }[]
}

/** Marks where a mention was cut out (private-use character, never in real messages). */
const GAP = ""

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function flattenPost(content: unknown): string {
  const c = (content ?? {}) as Record<string, unknown>
  const body =
    (Array.isArray(c.content) ? c : (Object.values(c)[0] as Record<string, unknown> | undefined)) ?? {}
  const lines: string[] = []
  if (typeof body.title === "string" && body.title) lines.push(body.title)
  for (const para of (Array.isArray(body.content) ? body.content : []) as unknown[]) {
    if (!Array.isArray(para)) continue
    let line = ""
    for (const el of para as Record<string, string | undefined>[]) {
      if (el.tag === "text" || el.tag === "a" || el.tag === "md") line += el.text ?? ""
      else if (el.tag === "at") line += el.user_id ?? (el.user_name ? `@${el.user_name}` : "")
      else if (el.tag === "code_block") line += `\n\`\`\`${el.language ?? ""}\n${el.text ?? ""}\n\`\`\`\n`
      else if (el.tag === "img") line += "[image]"
      else if (el.tag === "media") line += "[video]"
      else if (el.tag === "emotion") line += el.emoji_type ? `:${el.emoji_type}:` : ""
    }
    lines.push(line)
  }
  return lines.join("\n")
}

function parseJson(s: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(s)
    return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** Plain text of a message before mention resolution. Non-text types become a short marker. */
export function rawText(msg: Pick<RawMessage, "message_type" | "content">): string {
  const parsed = parseJson(msg.content)
  switch (msg.message_type) {
    case "text":
      return String(parsed?.text ?? "")
    case "post":
      return flattenPost(parsed)
    case "image":
      return "[image]"
    case "file":
      return parsed?.file_name ? `[file ${String(parsed.file_name)}]` : "[file]"
    case "audio":
      return "[audio]"
    case "media":
      return parsed?.file_name ? `[video ${String(parsed.file_name)}]` : "[video]"
    case "sticker":
      return "[sticker]"
    case "interactive":
      return "[card]"
    default:
      return `[${msg.message_type}]`
  }
}

export function parseMessageText(
  msg: Pick<RawMessage, "message_type" | "content" | "mentions">,
  botOpenId: string | undefined,
): ParsedText {
  const mentions = (msg.mentions ?? []).map((m) => ({
    key: m.key,
    openId: m.id?.open_id || undefined,
    name: m.name,
    isBot: Boolean(botOpenId && m.id?.open_id === botOpenId),
  }))
  let text = rawText(msg)
  const mentionAll = /@_all(?![\w])/.test(text) || mentions.some((m) => m.key === "@_all")
  // Longest keys first is not enough on its own ("@_user_1" is a prefix of "@_user_10"); the (?!\d)
  // guard keeps "@_user_1" from matching inside "@_user_10".
  for (const m of mentions) {
    if (m.key === "@_all") continue
    const re = new RegExp(`[ \\t]?${escapeRe(m.key)}(?!\\d)[ \\t]?`, "g")
    text = text.replace(re, m.isBot ? GAP : `${GAP}@${m.name ?? m.key.slice(1)}${GAP}`)
  }
  // Each replacement eats one blank on either side and marks the gap; gaps collapse to one space and
  // vanish at line ends, so spacing elsewhere (code blocks, indentation) is left alone.
  text = text
    .replace(/+/g, GAP)
    .replace(/^|$/gm, "")
    .replace(//g, " ")
    .replace(/@_all(?![\w])/g, "@all")
    .trim()
  return { text, mentionsBot: mentions.some((m) => m.isBot), mentionAll, mentions }
}
