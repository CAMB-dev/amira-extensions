/**
 * What setup needs from builder B: the fetch-only device flow (adapters/lark/register.ts), the
 * credential check (adapters/lark/auth.ts) and the QR renderer (qr/render.ts). None of these load
 * the Feishu SDK. The shapes below mirror B's exports (spec §12.5, §13.1); they are loaded lazily
 * so `/connector` costs nothing until setup runs, and tests inject fakes.
 */

import type { RegistrationStart as RegistrationStartB } from "../adapters/lark/register.ts"

export type LarkBrand = "feishu" | "lark"

/** B's RegistrationStart: deviceCode/userCode/url/expiresAt/intervalMs, plus host bookkeeping. */
export interface RegistrationStart {
  deviceCode: string
  userCode: string
  url: string
  expiresAt: number
  intervalMs: number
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

let cached: Promise<LarkSetupDeps> | undefined

/** What renderQr gives when no code can be drawn: the caller shows the link. */
function linkOnly(): QrRender {
  return { style: "link", lines: [], cols: 0, rows: 0, version: 0 }
}

/** Loads the setup modules on first use (typed dynamic imports, so tsc checks the shapes above). */
export function loadLarkSetupDeps(): Promise<LarkSetupDeps> {
  cached ??= (async (): Promise<LarkSetupDeps> => {
    const [register, auth, qr] = await Promise.all([
      import("../adapters/lark/register.ts"),
      import("../adapters/lark/auth.ts"),
      // Only the "create the bot app" flow draws a code; if the QR module cannot load, setup
      // still works and that flow shows the link alone.
      import("../qr/render.ts").catch(() => undefined),
    ])
    return {
      // A start only ever comes from beginRegistration, so it carries B's host bookkeeping too.
      beginRegistration: (opts) => register.beginRegistration(opts),
      waitForRegistration: (start, opts) =>
        register.waitForRegistration(start as unknown as RegistrationStartB, opts),
      checkLarkApp: auth.checkLarkApp,
      renderQr: qr?.renderQr ?? linkOnly,
    }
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
