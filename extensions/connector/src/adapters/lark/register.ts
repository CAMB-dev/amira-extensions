/**
 * Scan-to-create a Feishu / Lark bot app: the RFC 8628 style device flow behind the SDK's
 * `registerApp`, reimplemented with fetch (spec §12.5) so the TUI never loads the 29 MB SDK.
 *
 * Mirrors node-sdk 1.77.0 (registerApp / startPolling) and lark-cli:
 * - POST https://accounts.feishu.cn/oauth/v1/app/registration, form-urlencoded.
 * - begin: action=begin&archetype=PersonalAgent&auth_method=client_secret&request_user_info=open_id tenant_brand
 * - QR content = verification_uri_complete + from=sdk&tp=sdk&source=node-sdk/amira [+ addons]
 * - poll: action=poll&device_code=…; pending and slow_down come back as HTTP 400 with a JSON body.
 * - The first poll response that says tenant_brand=lark switches the host to accounts.larksuite.com, once.
 *
 * Must not import @larksuiteoapi/node-sdk (checked by test/lark/no-sdk.test.ts).
 */
import { gzipSync } from "node:zlib"
import type { LarkBrand } from "./auth.ts"

export interface RegistrationStart {
  deviceCode: string
  userCode: string
  /** 二维码内容 = 浏览器链接，二者相同。 */
  url: string
  /** From expires_in (3600 s observed), or the older expire_in spelling. */
  expiresAt: number
  /** Default 5000. Grows by 5 s on slow_down. */
  intervalMs: number
  /** Brand the flow started on. */
  brand: LarkBrand
  /** Current accounts host; switches to the Lark host once when the poll reports tenant_brand=lark. */
  host: string
  /** Lark host to switch to (overridable in tests). */
  larkHost: string
  /** Whether the host switch already happened. */
  switched: boolean
}

export type RegistrationPoll =
  | { state: "pending" }
  | { state: "slow_down"; intervalMs: number }
  | { state: "done"; appId: string; appSecret: string; openId?: string; brand: "feishu" | "lark" }
  | { state: "denied" | "expired" }
  | { state: "error"; message: string }

export const ACCOUNTS_HOSTS: Record<LarkBrand, string> = {
  feishu: "https://accounts.feishu.cn",
  lark: "https://accounts.larksuite.com",
}
const ENDPOINT = "/oauth/v1/app/registration"
const SOURCE = "node-sdk/amira"
export const GROUP_MSG_SCOPE = "im:message.group_msg"

export interface BeginOptions {
  brand: LarkBrand
  collectGroupMessages: boolean
  fetch?: typeof fetch
  signal?: AbortSignal
  /** Tests: replace the accounts hosts (scheme + host, no path). */
  hosts?: Partial<Record<LarkBrand, string>>
}

/** node-sdk encodeAddons: JSON → gzip → base64url without padding. */
export function encodeAddons(addons: unknown): string {
  return gzipSync(Buffer.from(JSON.stringify(addons))).toString("base64url")
}

type Json = Record<string, unknown>

async function call(
  host: string,
  form: Record<string, string>,
  f: typeof fetch,
  signal?: AbortSignal,
): Promise<Json> {
  const res = await f(`${host}${ENDPOINT}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal,
  })
  const text = await res.text()
  try {
    const body = JSON.parse(text) as Json
    if (body && typeof body === "object") return body
  } catch {
    // fall through
  }
  return { error: "invalid_response", error_description: `HTTP ${res.status}: ${text.slice(0, 200)}` }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

export async function beginRegistration(opts: BeginOptions): Promise<RegistrationStart> {
  const f = opts.fetch ?? fetch
  const hosts = { ...ACCOUNTS_HOSTS, ...opts.hosts }
  const host = hosts[opts.brand]
  const body = await call(
    host,
    {
      action: "begin",
      archetype: "PersonalAgent",
      auth_method: "client_secret",
      request_user_info: "open_id tenant_brand",
    },
    f,
    opts.signal,
  )
  const deviceCode = str(body.device_code)
  const complete = str(body.verification_uri_complete)
  if (!deviceCode || !complete) {
    const why = str(body.error_description) ?? str(body.error) ?? JSON.stringify(body).slice(0, 200)
    throw new Error(`Could not start app registration: ${why}`)
  }
  const url = new URL(complete)
  url.searchParams.set("from", "sdk")
  url.searchParams.set("tp", "sdk")
  url.searchParams.set("source", SOURCE)
  // No name/desc presets: they make the URL (and the QR code) a lot bigger.
  if (opts.collectGroupMessages)
    url.searchParams.set("addons", encodeAddons({ scopes: { tenant: [GROUP_MSG_SCOPE] } }))
  const expiresIn = num(body.expires_in) ?? num(body.expire_in) ?? 600
  return {
    deviceCode,
    userCode: str(body.user_code) ?? "",
    url: url.toString(),
    expiresAt: Date.now() + expiresIn * 1000,
    intervalMs: (num(body.interval) ?? 5) * 1000,
    brand: opts.brand,
    host,
    larkHost: hosts.lark,
    switched: opts.brand === "lark",
  }
}

/**
 * One poll. Mutates `start.host` / `start.switched` on the Lark host switch and `start.intervalMs`
 * on slow_down, so callers can keep passing the same object.
 */
export async function pollRegistration(
  start: RegistrationStart,
  opts: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<RegistrationPoll> {
  if (Date.now() >= start.expiresAt) return { state: "expired" }
  const f = opts.fetch ?? fetch
  let body: Json
  try {
    body = await call(start.host, { action: "poll", device_code: start.deviceCode }, f, opts.signal)
    const info = (body.user_info ?? {}) as Json
    if (info.tenant_brand === "lark" && !start.switched) {
      start.switched = true
      start.host = start.larkHost
      body = await call(start.host, { action: "poll", device_code: start.deviceCode }, f, opts.signal)
    }
  } catch (e) {
    if (opts.signal?.aborted) throw e
    return { state: "error", message: `Network error: ${(e as Error).message}` }
  }
  const appId = str(body.client_id)
  const appSecret = str(body.client_secret)
  if (appId && appSecret) {
    const info = (body.user_info ?? {}) as Json
    const brand: LarkBrand =
      info.tenant_brand === "lark" ? "lark" : info.tenant_brand === "feishu" ? "feishu" : start.brand
    return { state: "done", appId, appSecret, openId: str(info.open_id), brand }
  }
  switch (body.error) {
    case "authorization_pending":
      return { state: "pending" }
    case "slow_down":
      start.intervalMs += 5000
      return { state: "slow_down", intervalMs: start.intervalMs }
    case "access_denied":
      return { state: "denied" }
    case "expired_token":
      return { state: "expired" }
    default: {
      const message =
        str(body.error_description) ?? str(body.error) ?? "Unexpected response from the registration service"
      return { state: "error", message }
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("aborted"))
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(signal.reason ?? new Error("aborted"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** 循环 poll 直到结束；回调用于 UI 刷新。Rejects only when `signal` aborts. */
export async function waitForRegistration(
  start: RegistrationStart,
  opts: {
    onTick?: (p: RegistrationPoll) => void
    signal: AbortSignal
    fetch?: typeof fetch
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  },
): Promise<RegistrationPoll> {
  const wait = opts.sleep ?? sleep
  for (;;) {
    await wait(Math.min(start.intervalMs, Math.max(0, start.expiresAt - Date.now())), opts.signal)
    const p = await pollRegistration(start, { fetch: opts.fetch, signal: opts.signal })
    opts.onTick?.(p)
    if (p.state !== "pending" && p.state !== "slow_down") return p
  }
}
