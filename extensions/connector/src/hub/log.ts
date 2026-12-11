/**
 * hub.log: JSONL `{at, level, scope, msg, ...fields}`, rotated at 5 MB keeping 3 old files
 * (spec §11.5). Everything is redacted before it is written; chat text is dropped unless
 * AMIRA_CONNECTOR_DEBUG=1.
 */
import { appendFileSync, existsSync, renameSync, statSync, unlinkSync } from "node:fs"
import { privateMode } from "./store.ts"

export type LogLevel = "debug" | "info" | "warn" | "error"
export interface HubLogger {
  log(level: LogLevel, scope: string, msg: string, fields?: Record<string, unknown>): void
  info(scope: string, msg: string, fields?: Record<string, unknown>): void
  warn(scope: string, msg: string, fields?: Record<string, unknown>): void
  error(scope: string, msg: string, fields?: Record<string, unknown>): void
}

const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [
    /\b(sk-[A-Za-z0-9_-]{8,}|xox[abpe]-[A-Za-z0-9-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g,
    "[redacted]",
  ],
  // Feishu tenant/app/user access tokens.
  [/\b[tua]-[A-Za-z0-9_-]{30,}\b/g, "[redacted token]"],
  [
    /("?(?:app_?secret|appSecret|client_secret|tenant_access_token|app_access_token|token|password)"?\s*[:=]\s*"?)[^"\s,}]+/gi,
    "$1[redacted]",
  ],
  [/\b[a-f0-9]{64}\b/g, "[redacted]"],
  // bidi controls and zero-width characters.
  [/[​-‏‪-‮⁦-⁩﻿]/g, ""],
]

/** Masks known secret values and common credential shapes. */
export function redactText(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) if (secret && secret.length >= 6) out = out.replaceAll(secret, "[redacted]")
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
  return out
}

const CHAT_FIELDS = new Set(["text", "content", "body", "message_text"])

export interface HubLogOptions {
  file: string
  secrets?: () => readonly string[]
  maxBytes?: number
  keep?: number
  debug?: boolean
  /** Also echo lines (serve in the foreground). */
  echo?: (line: string) => void
  /** Called with every written entry (the daemon turns info+ into `log` events). */
  onEntry?: (level: LogLevel, text: string) => void
  now?: () => number
}

export class HubLog implements HubLogger {
  private readonly maxBytes: number
  private readonly keep: number
  constructor(private readonly options: HubLogOptions) {
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024
    this.keep = options.keep ?? 3
  }

  log(level: LogLevel, scope: string, msg: string, fields: Record<string, unknown> = {}): void {
    if (level === "debug" && !this.options.debug) return
    const kept: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(fields)) {
      if (CHAT_FIELDS.has(key) && !this.options.debug) {
        if (typeof value === "string") kept[`${key}Length`] = value.length
        continue
      }
      kept[key] = value instanceof Error ? value.message : value
    }
    const secrets = this.options.secrets?.() ?? []
    const entry = { at: (this.options.now ?? Date.now)(), level, scope, msg, ...kept }
    let line: string
    try {
      line = redactText(JSON.stringify(entry), secrets)
    } catch {
      line = redactText(JSON.stringify({ at: entry.at, level, scope, msg }), secrets)
    }
    this.write(`${line}\n`)
    const text = redactText(`${scope}: ${msg}`, secrets)
    this.options.echo?.(`${new Date(entry.at).toISOString()} ${level.padEnd(5)} ${text}`)
    this.options.onEntry?.(level, text)
  }
  info(scope: string, msg: string, fields?: Record<string, unknown>): void {
    this.log("info", scope, msg, fields)
  }
  warn(scope: string, msg: string, fields?: Record<string, unknown>): void {
    this.log("warn", scope, msg, fields)
  }
  error(scope: string, msg: string, fields?: Record<string, unknown>): void {
    this.log("error", scope, msg, fields)
  }

  private write(line: string): void {
    const file = this.options.file
    try {
      const size = existsSync(file) ? statSync(file).size : 0
      if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) this.rotate()
      appendFileSync(file, line, { mode: 0o600 })
      privateMode(file, 0o600)
    } catch {
      // Logging must never take the hub down.
    }
  }

  private rotate(): void {
    const file = this.options.file
    const oldest = `${file}.${this.keep}`
    if (existsSync(oldest)) unlinkSync(oldest)
    for (let i = this.keep - 1; i >= 1; i--)
      if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`)
    renameSync(file, `${file}.1`)
  }
}

/** A logger that drops everything (tests, or before the log file exists). */
export const nullLogger: HubLogger = { log() {}, info() {}, warn() {}, error() {} }
