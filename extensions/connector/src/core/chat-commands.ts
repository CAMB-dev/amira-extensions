/** Words that act as commands when a message is only that word (spec 15.2). */
export type ChatCommand =
  | { name: "stop" | "new" | "status" | "help" }
  | { name: "answer"; verb: "yes" | "always" | "no"; id: string }

/**
 * The command a message is, if it is nothing but one: `stop`, `new`, `status`, `help` (a leading
 * slash is fine), or `yes|always|no <id>` answering a request. There is deliberately no command
 * that changes the permission mode, the model or the working directory.
 */
export function parseChatCommand(text: string): ChatCommand | undefined {
  const t = text.trim().toLowerCase().replace(/^\//, "")
  if (t === "stop" || t === "new" || t === "status" || t === "help") return { name: t }
  const m = /^(yes|always|no|y|n)\s+([a-z2-7]{8})$/.exec(t)
  if (m) {
    const verb = m[1] === "y" ? "yes" : m[1] === "n" ? "no" : (m[1] as "yes" | "always" | "no")
    return { name: "answer", verb, id: m[2]! }
  }
  return undefined
}

export const HELP_TEXT = [
  "Commands (send the word alone; in a group, @ the bot first):",
  "• `stop` — stop the current turn",
  "• `new` — start a fresh session for this thread",
  "• `status` — show this thread's session",
  "• `help` — this list",
  "• `yes <id>` / `always <id>` / `no <id>` — answer a request by its id",
  "The permission mode, model and working directory can only be changed on the local machine.",
].join("\n")
