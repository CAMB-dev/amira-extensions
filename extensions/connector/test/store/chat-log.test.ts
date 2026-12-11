import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, readFileSync } from "node:fs"
import { type ChatLogEntry, FileChatLog, MemoryChatLog } from "../../src/store/chat-log.ts"
import { chatLogFile } from "../../src/store/paths.ts"
import { FakeClock } from "../helpers/fake-clock.ts"
import { sandbox } from "../helpers/fixtures.ts"

let box: ReturnType<typeof sandbox>
afterEach(() => box?.cleanup())

const entry = (i: number, at: number): ChatLogEntry => ({
  at,
  msgId: `m${i}`,
  thread: `fake:ws:g:m${i}`,
  from: { userId: "u", name: "U" },
  allowed: i % 2 === 0,
  text: `message ${i}`,
})

describe("chat log", () => {
  test("appends per chat and reads since a time", () => {
    box = sandbox()
    const clock = new FakeClock()
    const log = new FileChatLog(box.home, undefined, clock)
    for (let i = 0; i < 5; i++) log.append("fake:ws:g", entry(i, clock.now() + i))
    log.append("fake:ws:other", entry(9, clock.now()))
    expect(log.read("fake:ws:g").map((e) => e.msgId)).toEqual(["m0", "m1", "m2", "m3", "m4"])
    expect(log.read("fake:ws:g", clock.now() + 2).map((e) => e.msgId)).toEqual(["m3", "m4"])
    expect(log.read("fake:ws:other")).toHaveLength(1)
  })

  test("keeps at most maxLines, rewriting once past 110%", () => {
    box = sandbox()
    const clock = new FakeClock()
    const log = new FileChatLog(box.home, { maxLines: 10, maxAgeMs: 1e12 }, clock)
    for (let i = 0; i < 12; i++) log.append("c", entry(i, clock.now() + i))
    const lines = readFileSync(chatLogFile(box.home, "c"), "utf8").trim().split("\n")
    expect(lines.length).toBe(10)
    expect(JSON.parse(lines[0]!).msgId).toBe("m2")
  })

  test("drops entries older than maxAge and skips a torn line", async () => {
    box = sandbox()
    const clock = new FakeClock()
    const log = new FileChatLog(box.home, { maxLines: 100, maxAgeMs: 1000 }, clock)
    log.append("c", entry(0, clock.now()))
    appendFileSync(chatLogFile(box.home, "c"), '{"at": 1, "tex')
    await clock.advance(2000)
    // A new process (fresh log object) repairs the torn line before appending.
    const later = new FileChatLog(box.home, { maxLines: 100, maxAgeMs: 1000 }, clock)
    later.append("c", entry(1, clock.now()))
    expect(later.read("c").map((e) => e.msgId)).toEqual(["m1"])
  })

  test("memory log", () => {
    const clock = new FakeClock()
    const log = new MemoryChatLog({ maxLines: 3, maxAgeMs: 1e12 }, clock)
    for (let i = 0; i < 5; i++) log.append("c", entry(i, clock.now() + i))
    expect(log.read("c").map((e) => e.msgId)).toEqual(["m2", "m3", "m4"])
  })
})
