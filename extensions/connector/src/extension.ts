import type { ExtensionAPI } from "@amira/api"

/** TUI entry (owned by the hub/CLI/TUI builder). Placeholder until that work lands. */
export default function (api: ExtensionAPI): void {
  if (process.env.AMIRA_CONNECTOR_CHILD) return
  void api
}
