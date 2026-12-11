/**
 * Masks credentials and strips characters that can disguise text, for everything sent to a chat
 * platform and everything written to hub.log.
 */

/** Bidi controls and zero-width characters (they can reorder or hide what a reader sees). */
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]/g

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, "")
}

const MASK = "[redacted]"

const PATTERNS: [RegExp, string | ((match: string, ...groups: string[]) => string)][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, MASK],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, MASK],
  [/\bxox[abpers]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, MASK],
  [/\b(t-|u-)[A-Za-z0-9._-]{30,}/g, MASK], // Feishu tenant / user access tokens
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_m, scheme) => `${scheme} ${MASK}`],
  // KEY=value / KEY: value where the name says it is secret (.env style, JSON, YAML).
  [
    /\b([A-Za-z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|_KEY)[A-Za-z0-9_.-]*)("?\s*[:=]\s*"?)(?!\d+(?:[\s"',;]|$))([^\s"',;]{4,})/gi,
    (_m, name, sep) => `${name}${sep}${MASK}`,
  ],
]

/**
 * Masks credentials in `text`. `secrets` are exact values to mask as well (the app secret, the
 * IPC token); values shorter than 6 characters are ignored so they cannot mask ordinary words.
 */
export function redact(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = stripInvisible(text)
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join(MASK)
  }
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement as string)
  }
  return out
}

/** "cli_a1b2…" — enough to recognise an app ID without printing it. */
export function maskId(id: string | undefined, keep = 8): string {
  if (!id) return ""
  return id.length <= keep ? id : `${id.slice(0, keep)}…`
}

/** "****abcd" */
export function maskSecret(secret: string | undefined): string {
  if (!secret) return ""
  return `****${secret.slice(-4)}`
}
