import { appendFileSync, existsSync, readFileSync } from "node:fs"
import type { Clock } from "../core/clock.ts"
import { realClock } from "../core/clock.ts"
import type { ChatKey, ThreadRef } from "../core/types.ts"
import { writeFileAtomic } from "./atomic.ts"
import { chatLogFile, connectorPaths } from "./paths.ts"
import { ensurePrivateDir, privateFileMode } from "./secure.ts"

/** One collected chat message (spec 4.4). */
export interface ChatLogEntry {
  at: number
  msgId: string
  thread: ThreadRef
  from: { userId: string; name?: string }
  /** Whether the sender was on the allowlist when it was collected. */
  allowed: boolean
  text: string
}

export interface ChatLogLimits {
  maxLines: number
  maxAgeMs: number
}
export const DEFAULT_CHAT_LOG_LIMITS: ChatLogLimits = { maxLines: 2000, maxAgeMs: 7 * 24 * 60 * 60 * 1000 }

/** Where collected messages go; a file per chat in the hub, memory in tests. */
export interface ChatLog {
  append(chat: ChatKey, entry: ChatLogEntry): void
  /** Entries of a chat, oldest first; `since` keeps only those strictly after it. */
  read(chat: ChatKey, since?: number): ChatLogEntry[]
}

function prune(entries: ChatLogEntry[], limits: ChatLogLimits, now: number): ChatLogEntry[] {
  const cutoff = now - limits.maxAgeMs
  const fresh = entries.filter((e) => e.at >= cutoff)
  return fresh.slice(-limits.maxLines)
}

export class MemoryChatLog implements ChatLog {
  readonly chats = new Map<ChatKey, ChatLogEntry[]>()
  constructor(
    private readonly limits: ChatLogLimits = DEFAULT_CHAT_LOG_LIMITS,
    private readonly clock: Clock = realClock,
  ) {}
  append(chat: ChatKey, entry: ChatLogEntry): void {
    const list = this.chats.get(chat) ?? []
    list.push(entry)
    this.chats.set(
      chat,
      list.length > this.limits.maxLines ? prune(list, this.limits, this.clock.now()) : list,
    )
  }
  read(chat: ChatKey, since = Number.NEGATIVE_INFINITY): ChatLogEntry[] {
    const cutoff = this.clock.now() - this.limits.maxAgeMs
    return (this.chats.get(chat) ?? []).filter((e) => e.at > since && e.at >= cutoff)
  }
}

/**
 * chats/<sha256(chatKey)[:16]>.jsonl, 0600. Appends a line per message; when a file grows 10%
 * past the line limit (or on first use holds entries older than the age limit) it is rewritten
 * with only the newest lines that are within the limits.
 */
export class FileChatLog implements ChatLog {
  private readonly counts = new Map<ChatKey, number>()
  constructor(
    readonly home: string,
    private readonly limits: ChatLogLimits = DEFAULT_CHAT_LOG_LIMITS,
    private readonly clock: Clock = realClock,
  ) {}

  private load(file: string): ChatLogEntry[] {
    return this.loadChecked(file).entries
  }

  /** Entries, and whether a line was damaged (a crash mid-append leaves a torn last line). */
  private loadChecked(file: string): { entries: ChatLogEntry[]; damaged: boolean } {
    if (!existsSync(file)) return { entries: [], damaged: false }
    const entries: ChatLogEntry[] = []
    const raw = readFileSync(file, "utf8")
    let damaged = raw.length > 0 && !raw.endsWith("\n")
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line) as ChatLogEntry
        if (typeof entry.at === "number" && typeof entry.text === "string") entries.push(entry)
        else damaged = true
      } catch {
        damaged = true
      }
    }
    return { entries, damaged }
  }

  private rewrite(file: string, entries: ChatLogEntry[]): void {
    writeFileAtomic(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(""))
  }

  append(chat: ChatKey, entry: ChatLogEntry): void {
    const file = chatLogFile(this.home, chat)
    ensurePrivateDir(connectorPaths(this.home).chats)
    let count = this.counts.get(chat)
    if (count === undefined) {
      // First use in this process: repair a torn line (so the next append starts on its own
      // line) and drop what is past the limits.
      const { entries: all, damaged } = this.loadChecked(file)
      const kept = prune(all, this.limits, this.clock.now())
      if (damaged || kept.length !== all.length) this.rewrite(file, kept)
      count = kept.length
    }
    const existed = existsSync(file)
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    if (!existed) privateFileMode(file)
    count++
    if (count > Math.ceil(this.limits.maxLines * 1.1)) {
      const kept = prune(this.load(file), this.limits, this.clock.now())
      this.rewrite(file, kept)
      count = kept.length
    }
    this.counts.set(chat, count)
  }

  read(chat: ChatKey, since = Number.NEGATIVE_INFINITY): ChatLogEntry[] {
    const cutoff = this.clock.now() - this.limits.maxAgeMs
    return this.load(chatLogFile(this.home, chat)).filter((e) => e.at > since && e.at >= cutoff)
  }
}
