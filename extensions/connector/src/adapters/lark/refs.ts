/**
 * ThreadRef / ChatKey layout for Feishu (spec §3), kept local to the adapter so it does not depend on
 * core/thread-ref.ts. Same rules: segments are encodeURIComponent'ed and joined with ":".
 *
 *   lark:<appId>:<chatId>:dm           a direct chat (one session per DM)
 *   lark:<appId>:<chatId>:<messageId>  a group thread rooted at messageId (root_id of replies)
 *   lark:<appId>:<chatId>:chat         the chat itself (membership events; posting creates a top-level message)
 */
import type { ChatKey, ThreadRef, UserKey } from "../../core/types.ts"

export const DM_ROOT = "dm"
export const CHAT_ROOT = "chat"

export interface LarkThread {
  appId: string
  chatId: string
  /** "dm", "chat" or a message id (om_…). */
  root: string
}

export function encodeLarkThread(appId: string, chatId: string, root: string): ThreadRef {
  return ["lark", appId, chatId, root].map(encodeURIComponent).join(":")
}

export function larkChatKey(appId: string, chatId: string): ChatKey {
  return ["lark", appId, chatId].map(encodeURIComponent).join(":")
}

export function larkUserKey(openId: string): UserKey {
  return `lark:${encodeURIComponent(openId)}`
}

export function decodeLarkThread(thread: ThreadRef): LarkThread {
  const parts = thread.split(":")
  if (parts.length !== 4 || parts[0] !== "lark") throw new Error(`not a lark thread: ${thread}`)
  const [, appId, chatId, root] = parts.map(decodeURIComponent) as [string, string, string, string]
  if (!appId || !chatId || !root) throw new Error(`not a lark thread: ${thread}`)
  return { appId, chatId, root }
}

/** True when the root is a real message id (group thread), false for the "dm" / "chat" pseudo roots. */
export function isMessageRoot(root: string): boolean {
  return root !== DM_ROOT && root !== CHAT_ROOT
}
