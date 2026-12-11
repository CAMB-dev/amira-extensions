/**
 * Long connection (spec §12.1): the SDK's raw WSClient + EventDispatcher. Not LarkChannel: its card
 * actions are queued without a return value, so it cannot answer a click with a toast or card.
 *
 * The SDK acks a frame only after the handler returns, and the platform redelivers anything not
 * acked within 3 s. So message and membership handlers return at once; only card.action.trigger
 * waits (bounded by the action budget) because its return value is the callback response.
 */
import * as Lark from "@larksuiteoapi/node-sdk"
import type { LarkBrand } from "./auth.ts"

export type WsState = "connecting" | "connected" | "reconnecting" | "failed" | "stopped"

export interface LarkWsHandlers {
  /** im.message.receive_v1, already merged header + event. Must not block. */
  message(data: Record<string, unknown>): void
  membership(data: Record<string, unknown>, joined: boolean): void
  /** card.action.trigger. The resolved value is sent back in the ack. */
  action(data: Record<string, unknown>): Promise<unknown>
}

export interface LarkWsOptions {
  appId: string
  appSecret: string
  brand: LarkBrand
  /** Base URL override (tests). */
  domain?: string
  handlers: LarkWsHandlers
  onState(state: WsState, detail?: string): void
  log?: (level: "debug" | "info" | "warn" | "error", msg: string) => void
  loggerLevel?: "error" | "warn" | "info" | "debug"
}

export interface LarkWs {
  /** Resolves on the first successful handshake; rejects if the first connect fails for good. */
  ready: Promise<void>
  close(): void
}

const LEVEL: Record<NonNullable<LarkWsOptions["loggerLevel"]>, Lark.LoggerLevel> = {
  error: Lark.LoggerLevel.error,
  warn: Lark.LoggerLevel.warn,
  info: Lark.LoggerLevel.info,
  debug: Lark.LoggerLevel.debug,
}

function sdkLogger(log: LarkWsOptions["log"]) {
  const fmt = (args: unknown[]) =>
    args
      .flat()
      .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a)))
      .join(" ")
  return {
    error: (...a: unknown[]) => log?.("error", fmt(a)),
    warn: (...a: unknown[]) => log?.("warn", fmt(a)),
    info: (...a: unknown[]) => log?.("info", fmt(a)),
    debug: (...a: unknown[]) => log?.("debug", fmt(a)),
    trace: (...a: unknown[]) => log?.("debug", fmt(a)),
  }
}

export function startLarkWs(opts: LarkWsOptions): LarkWs {
  const logger = sdkLogger(opts.log)
  const loggerLevel = LEVEL[opts.loggerLevel ?? "warn"]
  const dispatcher = new Lark.EventDispatcher({ loggerLevel, logger }).register({
    "im.message.receive_v1": (data: Record<string, unknown>) => {
      opts.handlers.message(data)
    },
    "im.chat.member.bot.added_v1": (data: Record<string, unknown>) => {
      opts.handlers.membership(data, true)
    },
    "im.chat.member.bot.deleted_v1": (data: Record<string, unknown>) => {
      opts.handlers.membership(data, false)
    },
    // Read receipts and DM-opened events arrive with the default event preset; ack them quietly.
    "im.message.message_read_v1": () => {},
    "im.chat.access_event.bot_p2p_chat_entered_v1": () => {},
    "card.action.trigger": (data: Record<string, unknown>) => opts.handlers.action(data),
  } as unknown as Record<string, (data: never) => unknown>)

  let settled = false
  let resolveReady!: () => void
  let rejectReady!: (e: Error) => void
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res
    rejectReady = rej
  })
  ready.catch(() => {})

  opts.onState("connecting")
  const client = new Lark.WSClient({
    appId: opts.appId,
    appSecret: opts.appSecret,
    domain: opts.domain ?? (opts.brand === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu),
    loggerLevel,
    logger,
    autoReconnect: true,
    source: "amira-connector",
    handshakeTimeoutMs: 15_000,
    onReady: () => {
      settled = true
      opts.onState("connected")
      resolveReady()
    },
    onError: (err: Error) => {
      opts.onState("failed", err.message)
      if (!settled) {
        settled = true
        rejectReady(err)
      }
    },
    onReconnecting: () => opts.onState("reconnecting"),
    onReconnected: () => opts.onState("connected"),
  })
  void client.start({ eventDispatcher: dispatcher })

  return {
    ready,
    close() {
      client.close({ force: true })
      opts.onState("stopped")
      if (!settled) {
        settled = true
        rejectReady(new Error("closed"))
      }
    },
  }
}
