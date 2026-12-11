import { readFileSync } from "node:fs"

/** The package version, reported by the hub in hub.json and status. */
export const HUB_VERSION: string = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version)
  } catch {
    return "0.0.0"
  }
})()
