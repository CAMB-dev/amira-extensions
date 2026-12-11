import path from "node:path"
import type { Clock } from "../core/clock.ts"
import { realClock } from "../core/clock.ts"
import type { ChatKey, ThreadRef } from "../core/types.ts"
import { readJsonFile, writeJsonAtomic } from "./atomic.ts"
import { ensurePrivateDir } from "./secure.ts"

export interface ThreadRecord {
  thread: ThreadRef
  chat: ChatKey
  chatName?: string
  /** The thread's first message, first 60 characters. */
  title?: string
  sessionId?: string
  cwd: string
  createdAt: number
  lastActiveAt: number
  lastTurnAt?: number
  lastCollectedAt?: number
  muted?: boolean
  offlineNoticeSent?: boolean
}
export interface ThreadsFile {
  version: 1
  threads: Record<ThreadRef, ThreadRecord>
}

export const PRUNE_AFTER_MS = 90 * 24 * 60 * 60 * 1000

/**
 * Thread ↔ session mapping (threads.json). Writes are throttled to one per second and atomic;
 * without a file it is in memory only (tests). Records idle for 90 days are dropped on load.
 */
export class ThreadStore {
  private readonly records = new Map<ThreadRef, ThreadRecord>()
  private timer: unknown
  private dirty = false

  constructor(
    readonly file?: string,
    private readonly clock: Clock = realClock,
    private readonly throttleMs = 1000,
  ) {
    if (!file) return
    const raw = readJsonFile(file) as ThreadsFile | undefined
    if (raw && raw.version === 1 && raw.threads && typeof raw.threads === "object") {
      const cutoff = clock.now() - PRUNE_AFTER_MS
      for (const [key, record] of Object.entries(raw.threads)) {
        if (record && typeof record === "object" && record.thread === key && record.lastActiveAt >= cutoff)
          this.records.set(key, record)
        else this.dirty = true
      }
      if (this.dirty) this.schedule()
    }
  }

  get(thread: ThreadRef): ThreadRecord | undefined {
    return this.records.get(thread)
  }

  list(): ThreadRecord[] {
    return [...this.records.values()]
  }

  set(record: ThreadRecord): ThreadRecord {
    this.records.set(record.thread, record)
    this.schedule()
    return record
  }

  update(thread: ThreadRef, change: Partial<ThreadRecord>): ThreadRecord | undefined {
    const record = this.records.get(thread)
    if (!record) return undefined
    Object.assign(record, change)
    for (const [key, value] of Object.entries(change))
      if (value === undefined) delete (record as unknown as Record<string, unknown>)[key]
    this.schedule()
    return record
  }

  delete(thread: ThreadRef): boolean {
    const had = this.records.delete(thread)
    if (had) this.schedule()
    return had
  }

  private schedule(): void {
    this.dirty = true
    if (!this.file || this.timer !== undefined) return
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, this.throttleMs)
  }

  /** Writes pending changes now (the hub calls this when it stops). */
  flush(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer)
      this.timer = undefined
    }
    if (!this.file || !this.dirty) return
    this.dirty = false
    ensurePrivateDir(path.dirname(this.file))
    const out: ThreadsFile = { version: 1, threads: Object.fromEntries(this.records) }
    writeJsonAtomic(this.file, out)
  }
}
