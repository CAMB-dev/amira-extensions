import { expect, test } from "bun:test"
import { createFakeAdapter } from "../../src/adapters/fake/index.ts"
import { createConnector } from "../../src/core/connector.ts"
import { localPrompt } from "../../src/core/router.ts"
import { MemoryChatLog } from "../../src/store/chat-log.ts"
import { memoryConfigSource } from "../../src/store/config.ts"
import { ThreadStore } from "../../src/store/threads.ts"
import { FakeBackend, type FakeSession } from "../helpers/fake-backend.ts"
import { FakeClock, flush } from "../helpers/fake-clock.ts"
import { ALICE, OWNER, testConfig } from "../helpers/fixtures.ts"

async function setup(max = 4) {
  const clock = new FakeClock()
  const fake = createFakeAdapter({ now: () => clock.now() })
  const backend = new FakeBackend(max)
  const threads = new ThreadStore(undefined, clock)
  const connector = createConnector({
    adapter: fake,
    backend,
    config: memoryConfigSource(testConfig("/w/default")),
    store: { threads, chatLog: new MemoryChatLog(undefined, clock) },
    clock,
  })
  await fake.start((e) => connector.onInbound(e), new AbortController().signal)
  return {
    clock,
    fake,
    backend,
    threads,
    connector,
    session: (t: string) => backend.sessions.get(t) as FakeSession,
  }
}

test("local text from the TUI prompts the thread's session and is not posted in the chat", async () => {
  const s = await setup()
  const e = s.fake.dm(OWNER, "hello")
  await s.fake.inject(e)
  await flush()
  s.session(e.thread).end()
  await s.clock.advance(1000)

  await s.connector.router.send(e.thread, "check the logs too")
  const call = s.session(e.thread).calls.at(-1)!
  expect(call.op).toBe("prompt")
  expect(call.text).toBe(localPrompt("check the logs too").text)
  expect(call.text).toContain('<local-message from="owner" via="local terminal">')
  expect(call.text).not.toContain("<chat-message")
  expect(call.display).toBe("check the logs too")
  // The local text itself never reaches the chat; the session's reply streams there as usual.
  expect(s.fake.sent.map((m) => s.fake.textOf(m)).some((t) => t.includes("check the logs"))).toBe(false)
  expect(s.connector.tail(e.thread).at(-1)).toMatchObject({
    kind: "user",
    text: "Local terminal: check the logs too",
  })
})

test("local text steers a running turn and resumes a released session", async () => {
  const s = await setup()
  const e = s.fake.dm(OWNER, "start")
  await s.fake.inject(e)
  await flush()
  await s.connector.router.send(e.thread, "also this")
  expect(s.session(e.thread).calls.map((c) => c.op)).toEqual(["prompt", "steer"])

  s.session(e.thread).end()
  await s.clock.advance(1000)
  const sessionId = s.threads.get(e.thread)!.sessionId
  await s.connector.router.release(e.thread)
  await flush()
  await s.connector.router.send(e.thread, "back again")
  expect(s.backend.acquired.at(-1)!.opts.resume).toBe(sessionId)
  expect(s.session(e.thread).calls.at(-1)!.op).toBe("prompt")
})

test("an unknown thread is refused; a failure rejects and lands in the tail, not the chat", async () => {
  const s = await setup()
  await expect(s.connector.router.send("fake:ws:nope:dm", "hi")).rejects.toThrow("No such thread")

  const e = s.fake.dm(OWNER, "start")
  await s.fake.inject(e)
  await flush()
  s.session(e.thread).end()
  await s.clock.advance(1000)
  await s.connector.router.release(e.thread)
  await flush()
  const posted = s.fake.sent.length
  s.backend.acquire = async () => {
    throw new Error("no amira on PATH")
  }
  await expect(s.connector.router.send(e.thread, "hi")).rejects.toThrow("no amira on PATH")
  expect(s.connector.tail(e.thread).at(-1)).toMatchObject({
    kind: "error",
    text: "Could not send your message: no amira on PATH",
  })
  expect(s.fake.sent.length).toBe(posted)
})

test("a local send waiting for a full pool or replacing a lost session says so in the tail, not the chat", async () => {
  const s = await setup(1)
  const a = s.fake.dm(OWNER, "a")
  await s.fake.inject(a)
  const lost = s.session(a.thread).sessionId
  s.session(a.thread).end()
  s.backend.closeSession(a.thread)
  const b = s.fake.dm(ALICE, "b")
  await s.fake.inject(b)
  s.session(b.thread).end()
  await flush()
  const posted = s.fake.sent.length
  s.backend.missing.add(lost)
  const pending = s.connector.router.send(a.thread, "are you there")
  await flush()
  expect(s.connector.tail(a.thread).at(-1)).toMatchObject({
    kind: "notice",
    text: "Queued: 1 request is ahead of this one.",
  })
  s.backend.closeSession(b.thread)
  await pending
  expect(s.connector.tail(a.thread).map((t) => t.text)).toContain(
    "The earlier session could not be found; started a new one.",
  )
  // Only the reply's stream reaches the chat.
  expect(s.fake.sent.slice(posted).map((m) => s.fake.textOf(m))).toEqual(["Thinking…"])
})

test("a turn the local text starts leaves the earlier chat message's reactions alone", async () => {
  const s = await setup()
  const e = s.fake.dm(OWNER, "hello")
  await s.fake.inject(e)
  await flush()
  s.session(e.thread).end()
  await flush()
  const reactions = () => s.fake.ops.filter((o) => o.op === "react").length
  const before = reactions()
  expect(before).toBeGreaterThan(0)
  await s.connector.router.send(e.thread, "one more thing")
  await flush()
  s.session(e.thread).end("error", "boom")
  await flush()
  expect(reactions()).toBe(before)

  // A chat message afterwards gets its reactions as usual.
  await s.fake.inject(s.fake.dm(OWNER, "next"))
  await flush()
  s.session(e.thread).end()
  await flush()
  expect(reactions()).toBeGreaterThan(before)
})
