import type { ChatKey, Identity, ThreadRef, UserKey } from "./types.ts"

/**
 * ThreadRef = "<platform>:<workspace>:<chat>:<root>"; each part URI-encoded, so it round-trips
 * whatever the platform IDs contain. The workspace is the app ID for lark (one machine may
 * connect two apps). `root` is "dm" for a direct chat, else the thread's root message ID.
 */
export interface ThreadParts {
  platform: string
  workspace: string
  chat: string
  root: string
}

export const DM_ROOT = "dm"

const enc = encodeURIComponent

export function encodeThread(parts: ThreadParts): ThreadRef {
  for (const [key, value] of Object.entries(parts))
    if (!value) throw new Error(`Thread part ${key} must not be empty`)
  return `${enc(parts.platform)}:${enc(parts.workspace)}:${enc(parts.chat)}:${enc(parts.root)}`
}

export function decodeThread(ref: ThreadRef): ThreadParts {
  const parts = ref.split(":")
  if (parts.length !== 4 || parts.some((p) => !p)) throw new Error(`Invalid thread reference: ${ref}`)
  const [platform, workspace, chat, root] = parts.map((p) => decodeURIComponent(p)) as [
    string,
    string,
    string,
    string,
  ]
  return { platform, workspace, chat, root }
}

export function isThreadRef(value: unknown): value is ThreadRef {
  if (typeof value !== "string") return false
  try {
    decodeThread(value)
    return true
  } catch {
    return false
  }
}

export function chatKey(platform: string, workspace: string, chat: string): ChatKey {
  return `${enc(platform)}:${enc(workspace)}:${enc(chat)}`
}

/** The chat a thread belongs to: its first three parts. */
export function chatOf(thread: ThreadRef): ChatKey {
  const p = decodeThread(thread)
  return chatKey(p.platform, p.workspace, p.chat)
}

export function dmThread(platform: string, workspace: string, chat: string): ThreadRef {
  return encodeThread({ platform, workspace, chat, root: DM_ROOT })
}

export function isDmThread(thread: ThreadRef): boolean {
  return decodeThread(thread).root === DM_ROOT
}

/** "lark:ou_xxx": what allowlists and approver lists hold. */
export function userKey(identity: Pick<Identity, "platform" | "userId">): UserKey {
  return `${identity.platform}:${identity.userId}`
}
