/**
 * Streaming replies (spec §12.4).
 *
 * Native (CardKit): create a card entity with streaming_mode, send it by card_id, then set the full
 * content of each changed element with a strictly increasing sequence; finish with the last content
 * and card settings (streaming_mode off + summary), plus a header when the turn failed or stopped.
 *
 * Fallback: when the card entity cannot be created (cardkit:card:write missing and the like), send a
 * normal card with the same layout and replace it with im/v1/messages PATCH. Transparent to core;
 * the adapter notes it in health().detail.
 */
import type { MessageRef, PostOptions, StreamFinal, StreamHandle, StreamView } from "../../core/types.ts"
import { ConnectorError } from "../../core/types.ts"
import { type LarkCardJson, renderStreamCard, STREAM_ELEMENTS, streamContents } from "./cards.ts"
import type { LarkRest } from "./rest.ts"

export interface StreamDeps {
  rest: LarkRest
  chatId: string
  /** Post an interactive message (content = JSON string) the way post() would, return its ref. */
  send(content: string, opts?: PostOptions): Promise<MessageRef>
  onFallback?(reason: string): void
  now?: () => number
}

function finalHeader(final: StreamFinal): { title: string; tone: "warn" | "danger" } | undefined {
  if (final.outcome === "error") return { title: "Failed", tone: "danger" }
  if (final.outcome === "aborted") return { title: "Stopped", tone: "warn" }
  return undefined
}

function finalSummary(final: StreamFinal): string {
  return final.summary.replace(/\s+/g, " ").trim().slice(0, 100) || " "
}

/** Serialises calls so an update never overtakes the previous one (sequence order matters). */
class Chain {
  #tail: Promise<unknown> = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(fn, fn)
    this.#tail = next.catch(() => {})
    return next
  }
}

export class CardKitStream implements StreamHandle {
  readonly startedAt: number
  #seq = 0
  #last: Record<string, string>
  #finished = false
  readonly #chain = new Chain()

  constructor(
    readonly msg: MessageRef,
    readonly cardId: string,
    private readonly rest: LarkRest,
    initial: StreamView,
    startedAt: number,
  ) {
    this.startedAt = startedAt
    this.#last = streamContents(initial)
  }

  /** Sequence numbers used so far (tests). */
  get sequence(): number {
    return this.#seq
  }

  update(view: StreamView): Promise<void> {
    return this.#chain.run(() => this.#push(view))
  }

  async #push(view: StreamView): Promise<void> {
    if (this.#finished) return
    const next = streamContents(view)
    // Text last: the typewriter effect looks best when status and tasks land first.
    for (const id of [STREAM_ELEMENTS.status, STREAM_ELEMENTS.tasks, STREAM_ELEMENTS.text]) {
      if (next[id] === this.#last[id]) continue
      await this.rest.setElementContent(this.cardId, id, next[id]!, ++this.#seq)
      this.#last[id] = next[id]!
    }
  }

  finish(view: StreamView, final: StreamFinal): Promise<void> {
    return this.#chain.run(async () => {
      if (this.#finished) return
      await this.#push(view)
      this.#finished = true
      await this.rest.setCardSettings(
        this.cardId,
        { config: { streaming_mode: false, summary: { content: finalSummary(final) } } },
        ++this.#seq,
      )
      const header = finalHeader(final)
      if (header) {
        const card = renderStreamCard(view, { streaming: false, summary: finalSummary(final), header })
        await this.rest.updateCard(this.cardId, card, ++this.#seq)
      }
    })
  }
}

export class PatchStream implements StreamHandle {
  readonly startedAt: number
  #lastJson: string
  #finished = false
  readonly #chain = new Chain()

  constructor(
    readonly msg: MessageRef,
    private readonly rest: LarkRest,
    private readonly chatId: string,
    initialJson: string,
    startedAt: number,
  ) {
    this.startedAt = startedAt
    this.#lastJson = initialJson
  }

  #render(card: LarkCardJson): Promise<void> {
    const json = JSON.stringify(card)
    if (json === this.#lastJson) return Promise.resolve()
    this.#lastJson = json
    return this.rest.patchMessage(this.chatId, this.msg.id, json)
  }

  update(view: StreamView): Promise<void> {
    return this.#chain.run(async () => {
      if (this.#finished) return
      await this.#render(renderStreamCard(view, { streaming: false }))
    })
  }

  finish(view: StreamView, final: StreamFinal): Promise<void> {
    return this.#chain.run(async () => {
      if (this.#finished) return
      this.#finished = true
      await this.#render(
        renderStreamCard(view, {
          streaming: false,
          summary: finalSummary(final),
          header: finalHeader(final),
        }),
      )
    })
  }
}

/** Kinds that mean "CardKit is not available to this app", as opposed to a passing failure. */
function cardKitUnavailable(e: unknown): boolean {
  return (
    e instanceof ConnectorError &&
    (e.kind === "forbidden" || e.kind === "unsupported" || e.kind === "not_found")
  )
}

export async function openLarkStream(
  deps: StreamDeps,
  initial: StreamView,
  opts?: PostOptions,
): Promise<StreamHandle> {
  const now = deps.now ?? Date.now
  let cardId: string | undefined
  try {
    cardId = await deps.rest.createCard(renderStreamCard(initial, { streaming: true, summary: "Working…" }))
  } catch (e) {
    if (!cardKitUnavailable(e)) throw e
    deps.onFallback?.(`CardKit unavailable (${(e as Error).message}); streaming by editing the card`)
  }
  if (cardId) {
    const msg = await deps.send(JSON.stringify({ type: "card", data: { card_id: cardId } }), opts)
    return new CardKitStream(msg, cardId, deps.rest, initial, now())
  }
  const json = JSON.stringify(renderStreamCard(initial, { streaming: false }))
  const msg = await deps.send(json, opts)
  return new PatchStream(msg, deps.rest, deps.chatId, json, now())
}
