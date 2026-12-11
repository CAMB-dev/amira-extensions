/** Notifications from local sessions to chat (phase 3); only the interface exists in phase 1. */
export interface NotifyEvent {
  kind: "turn.end" | "approval" | "blocked" | "error"
  sessionId: string
  title: string
  summary: string
  approval?: { id: string; tool?: string }
}
export interface Notifier {
  /** false = not sent (the user is at the terminal, rate limited, no homeChannel). */
  notify(event: NotifyEvent): Promise<boolean>
}
export const nullNotifier: Notifier = { notify: async () => false }
