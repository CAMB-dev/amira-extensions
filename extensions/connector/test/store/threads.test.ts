import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { connectorPaths } from "../../src/store/paths.ts"
import { PRUNE_AFTER_MS, type ThreadRecord, ThreadStore } from "../../src/store/threads.ts"
import { FakeClock } from "../helpers/fake-clock.ts"
import { sandbox } from "../helpers/fixtures.ts"

let box: ReturnType<typeof sandbox>
afterEach(() => box?.cleanup())

const rec = (thread: string, at: number): ThreadRecord => ({
  thread,
  chat: "fake:ws:g",
  cwd: "/w",
  createdAt: at,
  lastActiveAt: at,
})

describe("threads.json", () => {
  test("writes are throttled to one per second", async () => {
    box = sandbox()
    const clock = new FakeClock()
    const file = connectorPaths(box.home).threads
    const store = new ThreadStore(file, clock)
    store.set(rec("fake:ws:g:1", clock.now()))
    store.update("fake:ws:g:1", { sessionId: "s1" })
    expect(existsSync(file)).toBe(false)
    await clock.advance(1000)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    expect(saved.version).toBe(1)
    expect(saved.threads["fake:ws:g:1"].sessionId).toBe("s1")
    store.update("fake:ws:g:1", { sessionId: undefined, muted: true })
    store.flush()
    const again = JSON.parse(readFileSync(file, "utf8"))
    expect(again.threads["fake:ws:g:1"].sessionId).toBeUndefined()
    expect(again.threads["fake:ws:g:1"].muted).toBe(true)
  })

  test("reloads, and drops records idle for 90 days", async () => {
    box = sandbox()
    const clock = new FakeClock()
    const file = connectorPaths(box.home).threads
    const store = new ThreadStore(file, clock)
    store.set(rec("fake:ws:g:old", clock.now() - PRUNE_AFTER_MS - 1))
    store.set(rec("fake:ws:g:new", clock.now()))
    store.flush()
    const reloaded = new ThreadStore(file, clock)
    expect(reloaded.list().map((r) => r.thread)).toEqual(["fake:ws:g:new"])
    expect(reloaded.delete("fake:ws:g:new")).toBe(true)
    expect(reloaded.get("fake:ws:g:new")).toBeUndefined()
  })

  test("memory only without a file", () => {
    const store = new ThreadStore()
    store.set(rec("fake:ws:g:1", 1))
    store.flush()
    expect(store.list()).toHaveLength(1)
  })
})
