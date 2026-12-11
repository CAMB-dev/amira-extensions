import { redactContent } from "./content.ts"
import { redact } from "./redact.ts"
import type { PlatformAdapter, StreamFinal, StreamHandle, StreamView } from "./types.ts"

/**
 * The adapter as core uses it: every text that leaves through post, edit or a stream is
 * redacted once more, whatever produced it (spec 9: all text sent to a platform is redacted).
 */
export function redactingAdapter(
  adapter: PlatformAdapter,
  secrets: () => readonly (string | undefined)[],
): PlatformAdapter {
  const view = (v: StreamView): StreamView => {
    const s = secrets()
    return {
      text: redact(v.text, s),
      tasks: v.tasks.map((t) => ({
        ...t,
        title: redact(t.title, s),
        ...(t.detail !== undefined ? { detail: redact(t.detail, s) } : {}),
      })),
      ...(v.status !== undefined ? { status: redact(v.status, s) } : {}),
    }
  }
  const final = (f: StreamFinal): StreamFinal => ({ ...f, summary: redact(f.summary, secrets()) })
  const safe: PlatformAdapter = {
    id: adapter.id,
    get capabilities() {
      return adapter.capabilities
    },
    get botIdentity() {
      return adapter.botIdentity
    },
    start: (onInbound, signal) => adapter.start(onInbound, signal),
    health: () => adapter.health(),
    post: (thread, content, opts) => adapter.post(thread, redactContent(content, secrets()), opts),
  }
  if (adapter.edit) safe.edit = (msg, content) => adapter.edit!(msg, redactContent(content, secrets()))
  if (adapter.openStream)
    safe.openStream = async (thread, initial, opts) => {
      const handle = await adapter.openStream!(thread, view(initial), opts)
      const wrapped: StreamHandle = {
        get msg() {
          return handle.msg
        },
        get startedAt() {
          return handle.startedAt
        },
        update: (v) => handle.update(view(v)),
        finish: (v, f) => handle.finish(view(v), final(f)),
      }
      return wrapped
    }
  if (adapter.react) safe.react = (msg, emoji, on) => adapter.react!(msg, emoji, on)
  if (adapter.upload)
    safe.upload = (thread, file) => adapter.upload!(thread, { ...file, name: redact(file.name, secrets()) })
  if (adapter.openDM) safe.openDM = (user) => adapter.openDM!(user)
  return safe
}
