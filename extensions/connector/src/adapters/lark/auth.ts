/**
 * Feishu / Lark app credentials: tenant_access_token and bot/v3/info (spec §12.5 "成功后").
 *
 * Fetch only. This file and register.ts are what the TUI process loads, so they must never import
 * @larksuiteoapi/node-sdk (spec §1.1; test/lark/no-sdk.test.ts checks the import graph).
 */
import { ConnectorError } from "../../core/types.ts"

export type LarkBrand = "feishu" | "lark"

export interface LarkCredentials {
  appId: string
  appSecret: string
  brand: LarkBrand
}

export interface LarkHttpOptions {
  fetch?: typeof fetch
  signal?: AbortSignal
  /** Override the open platform base URL (tests: a local Bun.serve). Default from the brand. */
  baseUrl?: string
}

export interface LarkBotInfo {
  openId: string
  name?: string
  /** bot/v3/info activate_status (2 = activated). */
  activateStatus?: number
  avatarUrl?: string
}

export const APP_ID_PATTERN = /^cli_[0-9a-fA-F]{16}$/

export function isLarkAppId(value: string): boolean {
  return APP_ID_PATTERN.test(value)
}

export function larkOpenBaseUrl(brand: LarkBrand): string {
  return brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn"
}

/** Developer console page of one app, shown when a fresh app is not usable yet. */
export function larkConsoleUrl(brand: LarkBrand, appId?: string): string {
  const base = `${larkOpenBaseUrl(brand)}/app`
  return appId ? `${base}/${encodeURIComponent(appId)}` : base
}

/** `cli_a1b2…` style, for logs and --json output. */
export function maskAppId(appId: string): string {
  return appId.length > 8 ? `${appId.slice(0, 8)}…` : appId
}

/** `****abcd` style. */
export function maskSecret(secret: string): string {
  return `****${secret.slice(-4)}`
}

interface LarkBody {
  code?: number
  msg?: string
  [key: string]: unknown
}

async function readBody(res: Response): Promise<LarkBody> {
  const text = await res.text()
  if (!text) return {}
  try {
    return JSON.parse(text) as LarkBody
  } catch {
    return { code: -1, msg: `HTTP ${res.status}: ${text.slice(0, 200)}` }
  }
}

/** Codes that mean the credentials themselves are wrong (token endpoint and token checks). */
const AUTH_CODES = new Set([10003, 10014, 99991661, 99991663, 99991664, 99991665, 99991668, 99991671])

export async function fetchTenantToken(
  creds: Pick<LarkCredentials, "appId" | "appSecret" | "brand">,
  opts: LarkHttpOptions = {},
): Promise<{ token: string; expiresAt: number }> {
  const f = opts.fetch ?? fetch
  const base = opts.baseUrl ?? larkOpenBaseUrl(creds.brand)
  let res: Response
  try {
    res = await f(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
      signal: opts.signal,
    })
  } catch (e) {
    if (opts.signal?.aborted) throw e
    throw new ConnectorError("transient", `cannot reach ${base}: ${(e as Error).message}`)
  }
  const body = await readBody(res)
  const token = typeof body.tenant_access_token === "string" ? body.tenant_access_token : ""
  if (body.code === 0 && token) {
    const expire = typeof body.expire === "number" ? body.expire : 7200
    return { token, expiresAt: Date.now() + expire * 1000 }
  }
  if (res.status >= 500)
    throw new ConnectorError("transient", `token: HTTP ${res.status}`, undefined, body.code)
  throw new ConnectorError("auth", `token: code=${body.code} ${body.msg ?? ""}`.trim(), undefined, body.code)
}

/**
 * Caches the tenant token and refreshes it 5 minutes before expiry. `invalidate()` after a call fails
 * with a token error; the next `get()` fetches a fresh one.
 */
export class TenantTokenSource {
  #cached?: { token: string; expiresAt: number }
  #inflight?: Promise<string>

  constructor(
    private readonly creds: LarkCredentials,
    private readonly opts: Omit<LarkHttpOptions, "signal"> = {},
  ) {}

  async get(signal?: AbortSignal): Promise<string> {
    if (this.#cached && this.#cached.expiresAt - 300_000 > Date.now()) return this.#cached.token
    this.#inflight ??= fetchTenantToken(this.creds, { ...this.opts, signal })
      .then((t) => {
        this.#cached = t
        return t.token
      })
      .finally(() => {
        this.#inflight = undefined
      })
    return this.#inflight
  }

  invalidate(): void {
    this.#cached = undefined
  }
}

export function isTokenErrorCode(code: unknown): boolean {
  return typeof code === "number" && AUTH_CODES.has(code)
}

export async function fetchBotInfo(
  token: string,
  brand: LarkBrand,
  opts: LarkHttpOptions = {},
): Promise<LarkBotInfo> {
  const f = opts.fetch ?? fetch
  const base = opts.baseUrl ?? larkOpenBaseUrl(brand)
  let res: Response
  try {
    res = await f(`${base}/open-apis/bot/v3/info`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: opts.signal,
    })
  } catch (e) {
    if (opts.signal?.aborted) throw e
    throw new ConnectorError("transient", `cannot reach ${base}: ${(e as Error).message}`)
  }
  const body = await readBody(res)
  const bot = (body.bot ?? {}) as {
    open_id?: string
    app_name?: string
    activate_status?: number
    avatar_url?: string
  }
  if (body.code === 0 && bot.open_id) {
    return {
      openId: bot.open_id,
      name: bot.app_name,
      activateStatus: bot.activate_status,
      avatarUrl: bot.avatar_url,
    }
  }
  if (isTokenErrorCode(body.code))
    throw new ConnectorError("auth", `bot/v3/info: code=${body.code} ${body.msg ?? ""}`.trim())
  if (res.status >= 500)
    throw new ConnectorError("transient", `bot/v3/info: HTTP ${res.status}`, undefined, body.code)
  throw new ConnectorError(
    "forbidden",
    `bot/v3/info: code=${body.code} ${body.msg ?? ""}`.trim(),
    undefined,
    body.code,
  )
}

export type LarkAppCheck =
  | { ok: true; bot: LarkBotInfo }
  | {
      ok: false
      /** auth = wrong App ID / Secret; not_ready = credentials work but the bot is not usable yet; network = could not reach the platform. */
      reason: "auth" | "not_ready" | "network"
      message: string
      /** Developer console link for the user to finish setup (publish, approve, enable the bot). */
      consoleUrl: string
    }

/**
 * Exchange the credentials for a tenant token and read bot/v3/info. Used by the TUI form's
 * "Test connection", `amira connector test` and right after scan-to-create. Never throws for
 * expected failures; it returns a reason the UI can show.
 */
export async function checkLarkApp(
  creds: LarkCredentials,
  opts: LarkHttpOptions = {},
): Promise<LarkAppCheck> {
  const consoleUrl = larkConsoleUrl(creds.brand, isLarkAppId(creds.appId) ? creds.appId : undefined)
  if (!isLarkAppId(creds.appId)) {
    return {
      ok: false,
      reason: "auth",
      message: "App ID should look like cli_ followed by 16 hex characters.",
      consoleUrl,
    }
  }
  if (!creds.appSecret) return { ok: false, reason: "auth", message: "App Secret is empty.", consoleUrl }
  try {
    const { token } = await fetchTenantToken(creds, opts)
    const bot = await fetchBotInfo(token, creds.brand, opts)
    return { ok: true, bot }
  } catch (e) {
    if (opts.signal?.aborted) throw e
    const err = e instanceof ConnectorError ? e : new ConnectorError("transient", String(e))
    if (err.kind === "auth") {
      return {
        ok: false,
        reason: "auth",
        message: `The App ID or App Secret was rejected (${err.message}).`,
        consoleUrl,
      }
    }
    if (err.kind === "transient") return { ok: false, reason: "network", message: err.message, consoleUrl }
    return {
      ok: false,
      reason: "not_ready",
      message: `The credentials work, but the bot is not available yet (${err.message}). The app may need to be published or approved by an admin, and the Bot feature must be enabled.`,
      consoleUrl,
    }
  }
}
