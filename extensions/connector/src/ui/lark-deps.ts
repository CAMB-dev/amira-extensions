/**
 * What setup needs from builder B: the fetch-only device flow (adapters/lark/register.ts), the
 * credential check (adapters/lark/auth.ts) and the QR renderer (qr/render.ts). None of these load
 * the Feishu SDK. The shapes below mirror B's exports (spec §12.5, §13.1); they are loaded lazily
 * so `/connector` costs nothing until setup runs, and tests inject fakes.
 */

export type LarkBrand = "feishu" | "lark"

/** B's RegistrationStart: deviceCode/userCode/url/expiresAt/intervalMs, plus host bookkeeping. */
export interface RegistrationStart {
  deviceCode: string
  userCode: string
  url: string
  expiresAt: number
  intervalMs: number
  [extra: string]: unknown
}
export type RegistrationPoll =
  | { state: "pending" }
  | { state: "slow_down"; intervalMs: number }
  | { state: "done"; appId: string; appSecret: string; openId?: string; brand: LarkBrand }
  | { state: "denied" | "expired" }
  | { state: "error"; message: string }

export type LarkAppCheck =
  | { ok: true; bot: { openId: string; name?: string; activateStatus?: number } }
  | { ok: false; reason: "auth" | "not_ready" | "network"; message: string; consoleUrl: string }

export type QrStyle = "halfblock" | "ascii" | "link"
export interface QrCaps {
  width: number
  height: number
  darkBackground: boolean
  ansi: boolean
  asciiOnly: boolean
  invert?: boolean
  quietZone?: number
}
export interface QrRender {
  style: QrStyle
  lines: string[]
  cols: number
  rows: number
  version: number
  /** Smallest columns × lines (text lines included) in which the half-block code fits. */
  need?: { width: number; height: number }
}

export interface LarkSetupDeps {
  beginRegistration(opts: {
    brand: LarkBrand
    collectGroupMessages: boolean
    signal?: AbortSignal
  }): Promise<RegistrationStart>
  waitForRegistration(
    start: RegistrationStart,
    opts: { onTick?: (p: RegistrationPoll) => void; signal: AbortSignal },
  ): Promise<RegistrationPoll>
  checkLarkApp(
    creds: { appId: string; appSecret: string; brand: LarkBrand },
    opts?: { signal?: AbortSignal },
  ): Promise<LarkAppCheck>
  renderQr(text: string, caps: QrCaps, prefer?: QrStyle): QrRender
}

// Computed specifiers: B's modules are resolved at run time, so this package typechecks on its own.
const REGISTER = "../adapters/lark/register.ts"
const AUTH = "../adapters/lark/auth.ts"
const QR = "../qr/render.ts"

let cached: Promise<LarkSetupDeps> | undefined

export function loadLarkSetupDeps(): Promise<LarkSetupDeps> {
  cached ??= (async () => {
    const [register, auth, qr] = await Promise.all([
      import(/* @vite-ignore */ new URL(REGISTER, import.meta.url).href),
      import(/* @vite-ignore */ new URL(AUTH, import.meta.url).href),
      import(/* @vite-ignore */ new URL(QR, import.meta.url).href),
    ])
    return {
      beginRegistration: register.beginRegistration,
      waitForRegistration: register.waitForRegistration,
      checkLarkApp: auth.checkLarkApp,
      renderQr: qr.renderQr,
    } as LarkSetupDeps
  })()
  cached.catch(() => {
    cached = undefined
  })
  return cached
}

/** Pretty one-line result of a credential check, never containing a secret. */
export function describeCheck(check: LarkAppCheck): string {
  if (check.ok) return `Bot “${check.bot.name ?? check.bot.openId}” is ready`
  return check.reason === "not_ready" ? `${check.message} Open ${check.consoleUrl}` : check.message
}
