/** Bounded map with a time-to-live, oldest-first eviction (insertion order). */
export class TtlLru<V> {
  readonly #map = new Map<string, { v: V; at: number }>()

  constructor(
    private readonly max: number,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): V | undefined {
    const e = this.#map.get(key)
    if (!e) return undefined
    if (this.now() - e.at > this.ttlMs) {
      this.#map.delete(key)
      return undefined
    }
    return e.v
  }

  set(key: string, v: V): void {
    this.#map.delete(key)
    this.#map.set(key, { v, at: this.now() })
    while (this.#map.size > this.max) this.#map.delete(this.#map.keys().next().value as string)
  }

  delete(key: string): void {
    this.#map.delete(key)
  }

  get size(): number {
    return this.#map.size
  }
}

/** Remembers keys for dedup: `seen(k)` is false the first time, true after (within TTL). */
export class Seen {
  readonly #lru: TtlLru<true>
  constructor(max: number, ttlMs: number, now?: () => number) {
    this.#lru = new TtlLru(max, ttlMs, now)
  }
  seen(key: string | undefined): boolean {
    if (!key) return false
    if (this.#lru.get(key)) return true
    this.#lru.set(key, true)
    return false
  }
}
