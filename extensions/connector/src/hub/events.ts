/** A ring of the last HUB_EVENT_RING hub events, served to `watch` long-polls (spec §11.4). */
import { HUB_EVENT_RING, HUB_WATCH_MAX_MS, type HubEvent, type HubWatchResult } from "./protocol.ts"

type Draft<E> = E extends HubEvent ? Omit<E, "seq" | "at"> : never
export type HubEventDraft = Draft<HubEvent>

export class EventRing {
  private readonly events: HubEvent[] = []
  private seq = 0
  private readonly waiters = new Set<() => void>()

  constructor(
    private readonly capacity = HUB_EVENT_RING,
    private readonly now: () => number = Date.now,
  ) {}

  get cursor(): number {
    return this.seq
  }

  push(draft: HubEventDraft): HubEvent {
    const event = { ...draft, seq: ++this.seq, at: this.now() } as HubEvent
    this.events.push(event)
    if (this.events.length > this.capacity) this.events.splice(0, this.events.length - this.capacity)
    for (const wake of [...this.waiters]) wake()
    return event
  }

  /** Events after sinceSeq; reset when some of them fell out of the ring or the cursor is from another hub. */
  since(sinceSeq: number): HubWatchResult {
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0 || sinceSeq > this.seq)
      return { reset: true, cursor: this.seq }
    const oldest = this.events[0]?.seq ?? this.seq + 1
    if (sinceSeq < this.seq && sinceSeq + 1 < oldest) return { reset: true, cursor: this.seq }
    return { events: this.events.filter((e) => e.seq > sinceSeq), cursor: this.seq }
  }

  /** Returns at once when there is something to say; otherwise waits for an event or the timeout. */
  wait(sinceSeq: number, timeoutMs: number, signal?: AbortSignal): Promise<HubWatchResult> {
    const first = this.since(sinceSeq)
    if ("reset" in first || first.events.length) return Promise.resolve(first)
    const ms = Math.max(
      0,
      Math.min(Number.isFinite(timeoutMs) ? timeoutMs : HUB_WATCH_MAX_MS, HUB_WATCH_MAX_MS),
    )
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(done)
        signal?.removeEventListener("abort", done)
        resolve(this.since(sinceSeq))
      }
      const timer = setTimeout(done, ms)
      this.waiters.add(done)
      signal?.addEventListener("abort", done, { once: true })
    })
  }

  /** Wakes every waiter (used on stop). */
  wakeAll(): void {
    for (const wake of [...this.waiters]) wake()
  }
}
