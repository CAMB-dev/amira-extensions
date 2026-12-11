import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

/** argv that starts the fake `amira` child (test/e2e/fixtures/fake-amira.ts) with this Bun. */
export const FAKE_AMIRA_ARGV = [
  process.execPath,
  path.join(import.meta.dir, "..", "e2e", "fixtures", "fake-amira.ts"),
]

export interface FakeAmiraLogEntry {
  pid: number
  kind: "start" | "cmd" | "exit"
  argv?: string[]
  cwd?: string
  child?: string
  thread?: string
  cmd?: string
  requestId?: string
  value?: unknown
  display?: unknown
}

export function readFakeLog(file: string): FakeAmiraLogEntry[] {
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as FakeAmiraLogEntry)
}

export async function eventually(check: () => boolean, message: string, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= end) throw new Error(`Timed out: ${message}`)
    await Bun.sleep(10)
  }
}

/** Starts the fixture once through the real pool path so later tests do not pay the cold start. */
export async function warmUp(): Promise<void> {
  const { RpcPool } = await import("../../src/sessions/rpc-pool.ts")
  const pool = new RpcPool({
    amiraArgv: FAKE_AMIRA_ARGV,
    maxChildren: 1,
    idleMinutes: 1,
    reapIntervalMs: 0,
    startupTimeoutMs: 60_000,
  })
  try {
    await pool.acquire("fake:ws:warm:up", { cwd: process.cwd() })
  } finally {
    await pool.close()
  }
}
