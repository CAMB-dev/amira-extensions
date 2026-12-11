/**
 * Outbound REST calls (spec §12.3): messages, reactions, CardKit. Plain fetch against the open
 * platform with the cached tenant token from auth.ts, so the same fake server covers it in tests and
 * the HTTP details (rate-limit headers, error codes) stay visible here.
 *
 * - Per-chat token bucket, 4 requests/s (Feishu allows 5 QPS per chat, shared by all bots).
 * - HTTP 429 or code 99991400: wait x-ogw-ratelimit-reset seconds and retry, up to 3 times, then
 *   ConnectorError("rate_limited", …, retryAfterMs).
 * - Token errors: drop the cached token and retry once.
 * - Error codes → ConnectorError kinds (mapLarkError).
 */
import { ConnectorError } from "../../core/types.ts"
import { isTokenErrorCode, type TenantTokenSource } from "./auth.ts"

export type ErrorKind = ConnectorError["kind"]

const TOO_LONG = new Set([230099, 230025, 230028])
const FORBIDDEN = new Set([
  230002, // bot is not in the chat
  230006, // bot ability not enabled
  230013, // no permission to message this user
  230027, // lacks permission
  230035, // sending to this chat is not allowed
  99991672, // app scope missing
  99991679, // user scope missing
])
const NOT_FOUND = new Set([230001, 230011, 230110, 231003])
const RATE_LIMITED = 99991400

export function mapLarkError(status: number, code: number | undefined, msg: string): ErrorKind {
  if (status === 429 || code === RATE_LIMITED) return "rate_limited"
  if (code !== undefined && TOO_LONG.has(code)) return "too_long"
  if (isTokenErrorCode(code)) return "auth"
  if (code !== undefined && FORBIDDEN.has(code)) return "forbidden"
  if (code !== undefined && NOT_FOUND.has(code)) return "not_found"
  if (status === 401) return "auth"
  if (status === 403) return "forbidden"
  if (status === 404) return "not_found"
  if (status >= 500) return "transient"
  if (/permission|forbidden|denied/i.test(msg)) return "forbidden"
  return "unsupported"
}

/**
 * Generic cell rate algorithm: `perSecond` sustained, `burst` back to back. take() resolves when the
 * caller may send; concurrent callers queue in call order.
 */
export class TokenBucket {
  readonly #tat = new Map<string, number>()
  readonly #interval: number

  constructor(
    perSecond: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
  ) {
    this.#interval = 1000 / perSecond
  }

  /** How long the caller has to wait; books the slot. */
  reserve(key: string): number {
    const now = this.now()
    if (this.#tat.size > 2000) for (const [k, t] of this.#tat) if (t < now) this.#tat.delete(k)
    const tat = Math.max(this.#tat.get(key) ?? now, now)
    const wait = Math.max(0, tat - now - (this.burst - 1) * this.#interval)
    this.#tat.set(key, tat + this.#interval)
    return wait
  }

  async take(key: string): Promise<void> {
    const wait = this.reserve(key)
    if (wait > 0) await this.sleep(wait)
  }
}

export interface RestOptions {
  baseUrl: string
  tokens: TenantTokenSource
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  bucket?: TokenBucket
  maxRateRetries?: number
}

interface Body {
  code?: number
  msg?: string
  data?: Record<string, unknown>
}

export interface RequestOptions {
  query?: Record<string, string>
  body?: unknown
  /** Rate-limit bucket key (chat id). Omit for calls not bound by the per-chat limit. */
  chat?: string
}

export class LarkRest {
  readonly #f: typeof fetch
  readonly #sleep: (ms: number) => Promise<void>
  readonly bucket: TokenBucket
  readonly #maxRateRetries: number

  constructor(private readonly opts: RestOptions) {
    this.#f = opts.fetch ?? fetch
    this.#sleep = opts.sleep ?? ((ms) => Bun.sleep(ms))
    this.bucket = opts.bucket ?? new TokenBucket(4, 4)
    this.#maxRateRetries = opts.maxRateRetries ?? 3
  }

  async request(method: string, path: string, ro: RequestOptions = {}): Promise<Record<string, unknown>> {
    let rateRetries = 0
    let tokenRetried = false
    for (;;) {
      if (ro.chat) await this.bucket.take(ro.chat)
      const token = await this.opts.tokens.get()
      const url = new URL(this.opts.baseUrl + path)
      for (const [k, v] of Object.entries(ro.query ?? {})) url.searchParams.set(k, v)
      let res: Response
      try {
        res = await this.#f(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(ro.body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
          },
          body: ro.body === undefined ? undefined : JSON.stringify(ro.body),
        })
      } catch (e) {
        throw new ConnectorError("transient", `${method} ${path}: ${(e as Error).message}`)
      }
      const text = await res.text()
      let body: Body = {}
      try {
        body = text ? (JSON.parse(text) as Body) : {}
      } catch {
        body = { code: undefined, msg: text.slice(0, 200) }
      }
      if (res.ok && body.code === 0) return body.data ?? {}
      const msg = body.msg ?? `HTTP ${res.status}`
      const kind = mapLarkError(res.status, body.code, msg)
      if (kind === "rate_limited") {
        const reset = Number(res.headers.get("x-ogw-ratelimit-reset"))
        const retryAfterMs = Number.isFinite(reset) && reset > 0 ? reset * 1000 : 1000
        if (rateRetries < this.#maxRateRetries) {
          rateRetries++
          await this.#sleep(retryAfterMs)
          continue
        }
        throw new ConnectorError(
          "rate_limited",
          `${method} ${path}: ${msg}`,
          retryAfterMs,
          body.code ?? res.status,
        )
      }
      if (kind === "auth" && !tokenRetried) {
        tokenRetried = true
        this.opts.tokens.invalidate()
        continue
      }
      throw new ConnectorError(
        kind,
        `${method} ${path}: code=${body.code ?? "-"} ${msg}`,
        undefined,
        body.code ?? res.status,
      )
    }
  }

  // ---------- messages ----------

  async createMessage(
    chatId: string,
    msgType: string,
    content: string,
    uuid?: string,
  ): Promise<{ messageId: string }> {
    const data = await this.request("POST", "/open-apis/im/v1/messages", {
      query: { receive_id_type: "chat_id" },
      body: { receive_id: chatId, msg_type: msgType, content, ...(uuid ? { uuid } : {}) },
      chat: chatId,
    })
    return { messageId: String(data.message_id ?? "") }
  }

  async replyMessage(
    chatId: string,
    messageId: string,
    msgType: string,
    content: string,
    inThread: boolean,
    uuid?: string,
  ): Promise<{ messageId: string }> {
    const data = await this.request(
      "POST",
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      {
        body: { msg_type: msgType, content, reply_in_thread: inThread, ...(uuid ? { uuid } : {}) },
        chat: chatId,
      },
    )
    return { messageId: String(data.message_id ?? "") }
  }

  /** Replace a card message (needs config.update_multi on the card). */
  async patchMessage(chatId: string, messageId: string, content: string): Promise<void> {
    await this.request("PATCH", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      body: { content },
      chat: chatId,
    })
  }

  async getMessage(messageId: string): Promise<{ rootId?: string; chatId?: string } | undefined> {
    const data = await this.request("GET", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`)
    const item = (data.items as Record<string, unknown>[] | undefined)?.[0]
    if (!item) return undefined
    return {
      rootId: typeof item.root_id === "string" && item.root_id ? item.root_id : undefined,
      chatId: typeof item.chat_id === "string" ? item.chat_id : undefined,
    }
  }

  async addReaction(chatId: string, messageId: string, emojiType: string): Promise<string> {
    const data = await this.request(
      "POST",
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      {
        body: { reaction_type: { emoji_type: emojiType } },
        chat: chatId,
      },
    )
    return String(data.reaction_id ?? "")
  }

  async deleteReaction(chatId: string, messageId: string, reactionId: string): Promise<void> {
    await this.request(
      "DELETE",
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
      { chat: chatId },
    )
  }

  // ---------- CardKit ----------

  async createCard(cardJson: unknown): Promise<string> {
    const data = await this.request("POST", "/open-apis/cardkit/v1/cards", {
      body: { type: "card_json", data: JSON.stringify(cardJson) },
    })
    const id = String(data.card_id ?? "")
    if (!id) throw new ConnectorError("unsupported", "cardkit create returned no card_id")
    return id
  }

  async setElementContent(
    cardId: string,
    elementId: string,
    content: string,
    sequence: number,
  ): Promise<void> {
    await this.request(
      "PUT",
      `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}/content`,
      { body: { content, sequence, uuid: `c_${cardId}_${sequence}` } },
    )
  }

  async setCardSettings(cardId: string, settings: unknown, sequence: number): Promise<void> {
    await this.request("PATCH", `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/settings`, {
      body: { settings: JSON.stringify(settings), sequence, uuid: `s_${cardId}_${sequence}` },
    })
  }

  async updateCard(cardId: string, cardJson: unknown, sequence: number): Promise<void> {
    await this.request("PUT", `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}`, {
      body: {
        card: { type: "card_json", data: JSON.stringify(cardJson) },
        sequence,
        uuid: `u_${cardId}_${sequence}`,
      },
    })
  }
}
