import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import type { ChatKey } from "../core/types.ts"

/** Amira's per-user directory: `$AMIRA_HOME`, or `~/.amira`. */
export function amiraHome(env: Record<string, string | undefined> = process.env): string {
  return env.AMIRA_HOME || path.join(os.homedir(), ".amira")
}

/** Everything the connector stores lives under `<home>/connector/`. */
export function connectorPaths(home: string) {
  const dir = path.join(home, "connector")
  return {
    dir,
    config: path.join(dir, "config.json"),
    credentials: path.join(dir, "credentials.json"),
    threads: path.join(dir, "threads.json"),
    chats: path.join(dir, "chats"),
    hubState: path.join(dir, "hub.json"),
    hubLock: path.join(dir, "hub.lock"),
    hubLog: path.join(dir, "hub.log"),
  }
}
export type ConnectorPaths = ReturnType<typeof connectorPaths>

/** The collected-messages log of one chat: chats/<sha256(chatKey)[:16]>.jsonl */
export function chatLogFile(home: string, chat: ChatKey): string {
  const hash = createHash("sha256").update(chat).digest("hex").slice(0, 16)
  return path.join(connectorPaths(home).chats, `${hash}.jsonl`)
}
