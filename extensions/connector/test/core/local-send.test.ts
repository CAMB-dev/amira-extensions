import { expect, test } from "bun:test"
import { createFakeAdapter } from "../../src/adapters/fake/index.ts"
import { createConnector } from "../../src/core/connector.ts"
import { localPrompt } from "../../src/core/router.ts"
import { MemoryChatLog } from "../../src/store/chat-log.ts"
import { memoryConfigSource } from "../../src/store/config.ts"
import { ThreadStore } from "../../src/store/threads.ts"
import { FakeBackend, type FakeSession } from "../helpers/fake-backend.ts"
import { FakeClock, flush } from "../helpers/fake-clock.ts"
import { OWNER, testConfig } from "../helpers/fixtures.ts"

async function setup() {
  const clock = new FakeClock()
  const fake = createFakeAdapter({ now: () => clock.now() })
  const backend = new FakeBackend(4)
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
