import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { type ConnectorConfig, defaultConfig, POLICY_PRESETS } from "../../src/store/schema.ts"

export function sandbox() {
  const root = mkdtempSync(path.join(os.tmpdir(), "cn-"))
  const home = path.join(root, "h")
  const cwd = path.join(root, "w")
  mkdirSync(home)
  mkdirSync(cwd)
  return { root, home, cwd, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

export const OWNER = { platform: "fake", userId: "owner", name: "Owner" }
export const ALICE = { platform: "fake", userId: "alice", name: "Alice" }
export const BOB = { platform: "fake", userId: "bob", name: "Bob" }
export const MALLORY = { platform: "fake", userId: "mallory", name: "Mallory" }

/** Owner + Alice allowlisted, Owner the approver; Bob and Mallory strangers. */
export function testConfig(
  cwd = path.resolve(os.tmpdir()),
  change?: (c: ConnectorConfig) => void,
): ConnectorConfig {
  const c = defaultConfig(cwd)
  c.rev = 1
  c.owner = "fake:owner"
  c.allowFrom = ["fake:owner", "fake:alice"]
  c.approvers = ["fake:owner"]
  // Tests exercise the allowlist rules, so pin the stricter group preset rather than the default.
  c.defaults.group = { ...POLICY_PRESETS["allowlist-mention"] }
  change?.(c)
  return c
}
