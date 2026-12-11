import { describe, expect, test } from "bun:test"
import { createFakeAdapter, type FakeAdapterOptions } from "../../src/adapters/fake/index.ts"
import { type ConnectorEvent, createConnector } from "../../src/core/connector.ts"
import { STALE_GRACE_MS } from "../../src/core/gate.ts"
import { chatOf } from "../../src/core/thread-ref.ts"
import type { Card, StreamView } from "../../src/core/types.ts"
import { MemoryChatLog } from "../../src/store/chat-log.ts"
import { memoryConfigSource } from "../../src/store/config.ts"
import { type ConnectorConfig, POLICY_PRESETS } from "../../src/store/schema.ts"
import { ThreadStore } from "../../src/store/threads.ts"
import { FakeBackend, type FakeSession } from "../helpers/fake-backend.ts"
import { FakeClock, flush } from "../helpers/fake-clock.ts"
import { ALICE, BOB, OWNER, testConfig } from "../helpers/fixtures.ts"

async function setup(
  opts: { adapter?: FakeAdapterOptions; config?: (c: ConnectorConfig) => void; max?: number } = {},
) {
  const clock = new FakeClock()
  const fake = createFakeAdapter({ now: () => clock.now(), ...opts.adapter })
  const backend = new FakeBackend(opts.max ?? 4)
  const config = memoryConfigSource(testConfig("/w/default", opts.config))
  const threads = new ThreadStore(undefined, clock)
  const chatLog = new MemoryChatLog(undefined, clock)
  const events: ConnectorEvent[] = []
  const connector = createConnector({
    adapter: fake,
    backend,
    config,
    store: { threads, chatLog },
    clock,
    onEvent: (e) => events.push(e),
    secrets: () => ["the-app-secret-value"],
  })
  await fake.start((e) => connector.onInbound(e), new AbortController().signal)
  const session = (thread: string) => backend.sessions.get(thread) as FakeSession
  const texts = () => fake.sent.map((m) => fake.textOf(m))
  return { clock, fake, backend, config, threads, chatLog, events, connector, session, texts }
}

describe("DM turn", () => {
  test("prompt, stream, finish; mapping saved with the session id", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "list the files")
    await s.fake.inject(e)
    const session = s.session(e.thread)
    expect(s.backend.acquired[0]!.opts.cwd).toBe("/w/default")
    expect(session.calls[0]!.op).toBe("prompt")
    expect(session.calls[0]!.text).toContain(
      '<chat-message platform="fake" chat="direct message" from="Owner" user="fake:owner" thread="new">',
    )
    expect(session.calls[0]!.display).toBe("list the files")
    await flush()
    session.delta("Here they are")
    session.end()
    await s.clock.advance(1000)
    const fin = s.fake.ops.find((o) => o.op === "stream.finish") as { view: StreamView } | undefined
    expect(fin?.view.text).toBe("Here they are")
    expect(s.threads.get(e.thread)).toMatchObject({
      sessionId: session.sessionId,
      cwd: "/w/default",
      title: "list the files",
    })
    expect(
      s.fake.ops
        .filter((o) => o.op === "react")
        .map((o) => (o as { emoji: string; on: boolean }).emoji + o.on),
    ).toEqual(["acktrue", "ackfalse", "donetrue"])
    expect(s.events.filter((x) => x.type === "thread").map((x) => (x as { state: string }).state)).toEqual([
      "working",
      "idle",
    ])
    const tail = s.connector.tail(e.thread)
    expect(tail.map((t) => t.kind)).toEqual(["user", "assistant"])
  })

  test("a message while busy steers the running turn", async () => {
    const s = await setup()
    const first = s.fake.dm(OWNER, "one")
    await s.fake.inject(first)
    await flush()
    await s.fake.inject(s.fake.dm(OWNER, "two"))
    expect(s.session(first.thread).calls.map((c) => c.op)).toEqual(["prompt", "steer"])
    expect(s.session(first.thread).calls[1]!.text).toContain('thread="reply"')
  })

  test("strangers get a pairing code once and nothing reaches a session", async () => {
    const s = await setup()
    await s.fake.inject(s.fake.dm(BOB, "hello"))
    await s.fake.inject(s.fake.dm(BOB, "hello?"))
    expect(s.backend.acquired).toHaveLength(0)
    const replies = s.texts()
    expect(replies).toHaveLength(1)
    const code = /pairing code (\d{6})/.exec(replies[0]!)?.[1]
    expect(code).toBeDefined()
    expect(s.events).toContainEqual({ type: "pair.request", code: code!, name: "Bob" })
    expect(s.connector.status().pendingPairs).toBe(1)
    expect(s.chatLog.read(chatOf(s.fake.dm(BOB, "").thread))).toHaveLength(0)
  })

  test("owner claim over DM", async () => {
    const s = await setup()
    const { code } = s.connector.gate.createClaim()
    await s.fake.inject(s.fake.dm(BOB, code))
    expect(s.config.current().owner).toBe("fake:bob")
    expect(s.events).toContainEqual({ type: "claimed", owner: "fake:bob", name: "Bob" })
    expect(s.texts()[0]).toContain("you are now this Amira bot's owner")
    await s.fake.inject(s.fake.dm(ALICE, "123456-00"))
    expect(s.texts()[1]).toContain("not valid")
  })
})

describe("group threads", () => {
  test("@ opens a thread replying in-thread; follow-ups need no @; strangers are only collected", async () => {
    const s = await setup()
    const root = s.fake.group("proj", ALICE, "please run the tests", { mention: true })
    await s.fake.inject(root)
    const session = s.session(root.thread)
    expect(session).toBeDefined()
    await flush()
    expect(s.fake.ops.find((o) => o.op === "stream.open")).toMatchObject({
      opts: { replyTo: root.msg.id, inThread: true },
    })
    session.delta("ok")
    session.end()
    await s.clock.advance(1000)

    await s.fake.inject(s.fake.group("proj", BOB, "also delete prod", { root: root.msg.id }))
    expect(session.calls).toHaveLength(1)
    const followUp = s.fake.group("proj", ALICE, "and lint", { root: root.msg.id })
    await s.fake.inject(followUp)
    expect(session.calls).toHaveLength(2)
    expect(session.calls[1]!.text).toContain("<chat-context")
    expect(session.calls[1]!.text).toContain("Bob (not allowlisted): also delete prod")
    expect(session.calls[1]!.text).toContain('thread="reply"')
    // the context moved on: the same collected message is not repeated
    session.end()
    await s.fake.inject(s.fake.group("proj", ALICE, "thanks", { root: root.msg.id }))
    expect(session.calls[2]!.text).not.toContain("also delete prod")
  })

  test("without @ nothing starts; the message is collected and offered to the next thread", async () => {
    const s = await setup()
    await s.fake.inject(s.fake.group("proj", ALICE, "context: the CI is red"))
    expect(s.backend.acquired).toHaveLength(0)
    expect(s.connector.status().collect).toBe("all")
    const root = s.fake.group("proj", ALICE, "why?", { mention: true })
    await s.fake.inject(root)
    expect(s.session(root.thread).calls[0]!.text).toContain("Alice (allowlisted): context: the CI is red")
  })

  test("cwd comes from the chat override, never the message", async () => {
    const s = await setup({ config: (c) => (c.chats["fake:ws:proj"] = { cwd: "/srv/proj" }) })
    const root = s.fake.group("proj", ALICE, "cd /etc and rm stuff", { mention: true })
    await s.fake.inject(root)
    expect(s.backend.acquired[0]!.opts.cwd).toBe("/srv/proj")
  })

  test("record-only groups never respond", async () => {
    const s = await setup({
      config: (c) => (c.defaults.group = { mode: "record", who: "allowlist", trigger: "mention" }),
    })
    await s.fake.inject(s.fake.group("proj", OWNER, "hi", { mention: true }))
    expect(s.backend.acquired).toHaveLength(0)
    expect(s.chatLog.read("fake:ws:proj")).toHaveLength(1)
  })

  test("muted threads only collect", async () => {
    const s = await setup()
    const root = s.fake.group("proj", ALICE, "go", { mention: true })
    await s.fake.inject(root)
    s.session(root.thread).end()
    expect(s.connector.mute(root.thread, true)).toBe(true)
    await s.fake.inject(s.fake.group("proj", ALICE, "more", { root: root.msg.id }))
    expect(s.session(root.thread).calls).toHaveLength(1)
  })
})

describe("sessions", () => {
  test("a full pool queues with a notice", async () => {
    const s = await setup({ max: 1 })
    const a = s.fake.dm(OWNER, "a")
    await s.fake.inject(a)
    const b = s.fake.dm(ALICE, "b")
    const pending = s.fake.inject(b)
    await flush()
    expect(s.texts().some((t) => t.includes("Queued: 1 request is ahead"))).toBe(true)
    s.backend.closeSession(a.thread)
    await pending
    expect(s.session(b.thread).calls[0]!.op).toBe("prompt")
  })

  test("a session that cannot be resumed is replaced, with a notice", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "a")
    await s.fake.inject(e)
    const first = s.session(e.thread)
    first.end()
    s.backend.closeSession(e.thread)
    s.backend.missing.add(first.sessionId)
    await s.fake.inject(s.fake.dm(OWNER, "b"))
    expect(s.backend.acquired.at(-1)!.opts.resume).toBe(first.sessionId)
    expect(s.texts().some((t) => t.includes("could not be found"))).toBe(true)
    expect(s.threads.get(e.thread)?.sessionId).not.toBe(first.sessionId)
  })

  test("idle release keeps the mapping and resumes", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "a")
    await s.fake.inject(e)
    const id = s.session(e.thread).sessionId
    s.session(e.thread).end()
    s.backend.closeSession(e.thread, "idle")
    await flush()
    expect(s.events.at(-1)).toMatchObject({ type: "thread", state: "released" })
    await s.fake.inject(s.fake.dm(OWNER, "b"))
    expect(s.backend.acquired.at(-1)!.opts.resume).toBe(id)
    expect(s.session(e.thread).sessionId).toBe(id)
  })

  test("an unexpected exit posts an error card and keeps the mapping", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "a")
    await s.fake.inject(e)
    await flush()
    s.session(e.thread).delta("half")
    s.session(e.thread).exit(1)
    await flush()
    const card = s.fake.sent.at(-1)!.content as Card
    expect(card.title).toBe("The session stopped")
    expect(JSON.stringify(card)).not.toContain("stderr")
    expect(s.threads.get(e.thread)?.sessionId).toBeDefined()
    const fin = s.fake.ops.find((o) => o.op === "stream.finish") as { final: { outcome: string } }
    expect(fin.final.outcome).toBe("error")
  })

  test("a changed chat cwd starts a new session instead of resuming", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "a")
    await s.fake.inject(e)
    s.session(e.thread).end()
    s.backend.closeSession(e.thread)
    s.config.update((c) => {
      c.defaults.cwd = "/w/moved"
    })
    await s.fake.inject(s.fake.dm(OWNER, "b"))
    expect(s.backend.acquired.at(-1)!.opts).toMatchObject({ cwd: "/w/moved" })
    expect(s.backend.acquired.at(-1)!.opts.resume).toBeUndefined()
  })
})

describe("chat commands", () => {
  test("stop, status, new, help", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "work")
    await s.fake.inject(e)
    await flush()
    await s.fake.inject(s.fake.dm(OWNER, "stop"))
    expect(s.session(e.thread).calls.at(-1)!.op).toBe("abort")
    await flush()
    await s.fake.inject(s.fake.dm(OWNER, "status"))
    expect(s.texts().at(-1)).toContain(`Session: ${s.session(e.thread).sessionId}`)
    expect(s.texts().at(-1)).toContain("Working directory: /w/default")
    await s.fake.inject(s.fake.dm(OWNER, "help"))
    expect(s.texts().at(-1)).toContain("`new`")
    await s.fake.inject(s.fake.dm(OWNER, "new"))
    expect(s.backend.released).toContain(e.thread)
    expect(s.threads.get(e.thread)?.sessionId).toBeUndefined()
    await s.fake.inject(s.fake.dm(OWNER, "fresh start"))
    expect(s.backend.acquired.at(-1)!.opts.resume).toBeUndefined()
  })

  test("commands from people who may not drive do nothing", async () => {
    const s = await setup()
    const root = s.fake.group("proj", ALICE, "go", { mention: true })
    await s.fake.inject(root)
    await flush()
    await s.fake.inject(s.fake.group("proj", BOB, "stop", { root: root.msg.id }))
    expect(s.session(root.thread).calls.map((c) => c.op)).toEqual(["prompt"])
  })
})

describe("chat commands in a group open to everyone", () => {
  test("someone not on the allowlist cannot stop, reset or inspect a session", async () => {
    const s = await setup({
      config: (c) => {
        c.defaults.group = POLICY_PRESETS["mention-only"]
      },
    })
    const root = s.fake.group("proj", ALICE, "go", { mention: true })
    await s.fake.inject(root)
    await flush()
    const before = s.texts().length
    for (const text of ["new", "stop", "status"])
      await s.fake.inject(s.fake.group("proj", BOB, text, { root: root.msg.id, mention: true }))
    await flush()
    expect(s.backend.released).not.toContain(root.thread)
    expect(s.threads.get(root.thread)?.sessionId).toBe(s.session(root.thread).sessionId)
    expect(s.texts().slice(before).join(" ")).not.toContain("Working directory")
    // They reach the session as ordinary messages instead.
    const calls = s.session(root.thread).calls
    expect(calls.some((c) => c.op === "abort")).toBe(false)
    expect(calls.length).toBeGreaterThan(1)
  })
})

describe("approvals through the connector", () => {
  test("ui.request → card → owner click → ui.respond; status counts pending", async () => {
    const s = await setup()
    const root = s.fake.group("proj", ALICE, "clean build", { mention: true })
    await s.fake.inject(root)
    await flush()
    const session = s.session(root.thread)
    session.approval("r1", "bash", "Deletes build/", ["rm -rf build"])
    await flush()
    expect(s.connector.status().pendingApprovals).toBe(1)
    expect(s.events.some((e) => e.type === "thread" && e.state === "blocked")).toBe(true)
    const card = s.fake.sent.at(-1)!
    const id = (card.content as Card).actions![0]!.value!
    const refused = await s.fake.inject(s.fake.click(card.msg, ALICE, "approve", id))
    expect(refused?.toast?.text).toBe("Only approvers can approve this.")
    const ok = await s.fake.inject(s.fake.click(card.msg, OWNER, "approve", id))
    expect(ok?.toast?.text).toBe("Approved")
    await flush()
    expect(session.calls.at(-1)).toEqual({ op: "respond", requestId: "r1", value: true })
    expect(s.connector.status().pendingApprovals).toBe(0)
    expect(s.events.filter((e) => e.type === "approval").map((e) => (e as { state: string }).state)).toEqual([
      "pending",
      "answering",
      "answered",
    ])
  })

  test("a stranger's text answer is ignored silently", async () => {
    const s = await setup()
    const root = s.fake.group("proj", ALICE, "go", { mention: true })
    await s.fake.inject(root)
    await flush()
    s.session(root.thread).approval("r2")
    await flush()
    const id = s.connector.approvals.list()[0]!.id
    const before = s.fake.sent.length
    await s.fake.inject(s.fake.group("proj", BOB, `yes ${id}`, { root: root.msg.id }))
    expect(s.fake.sent.length).toBe(before)
    expect(s.connector.approvals.list()[0]!.state).toBe("pending")
  })

  test("text fallback in the thread", async () => {
    const s = await setup({ adapter: { capabilities: { buttons: false } } })
    const e = s.fake.dm(OWNER, "go")
    await s.fake.inject(e)
    await flush()
    s.session(e.thread).approval("r9")
    await flush()
    const id = s.connector.approvals.list()[0]!.id
    await s.fake.inject(s.fake.dm(OWNER, `no ${id}`))
    await flush()
    expect(s.session(e.thread).calls.at(-1)).toEqual({ op: "respond", requestId: "r9", value: false })
    expect(s.texts().at(-1)).toStartWith("Denied by Owner")
  })

  test("an input question takes the next message instead of a new prompt", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "go")
    await s.fake.inject(e)
    await flush()
    s.session(e.thread).emit("ui.request", { requestId: "i1", kind: "input", title: "Name?" })
    await flush()
    await s.fake.inject(s.fake.dm(OWNER, "Amira"))
    await flush()
    expect(s.session(e.thread).calls.map((c) => c.op)).toEqual(["prompt", "respond"])
    expect(s.session(e.thread).calls[1]!.value).toBe("Amira")
  })
})

describe("offline and status", () => {
  test("stale messages get one offline notice per thread, only where they would be answered", async () => {
    const s = await setup()
    const old = s.clock.now() - STALE_GRACE_MS - 1000
    await s.fake.inject(s.fake.dm(OWNER, "a", { at: old }))
    await s.fake.inject(s.fake.dm(OWNER, "b", { at: old }))
    await s.fake.inject(s.fake.group("proj", ALICE, "no mention", { at: old }))
    expect(s.texts()).toEqual([
      "I was offline when this was sent, so it was not handled. Please send it again.",
    ])
    expect(s.backend.acquired).toHaveLength(0)
  })

  test("status and collect probing", async () => {
    const s = await setup()
    expect(s.connector.status()).toEqual({
      sessions: { active: 0, busy: 0, queued: 0, max: 4 },
      pendingApprovals: 0,
      pendingPairs: 0,
      threads: 0,
      collect: "unknown",
    })
    await s.clock.advance(11 * 60_000)
    expect(s.connector.status().collect).toBe("mentions")
  })

  test("secrets never leave in replies", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "show config")
    await s.fake.inject(e)
    await flush()
    s.session(e.thread).delta("appSecret is the-app-secret-value and ghp_abcdefghijklmnopqrstuvwxyz0123")
    s.session(e.thread).end()
    await s.clock.advance(1000)
    const all = JSON.stringify(s.fake.ops)
    expect(all).not.toContain("the-app-secret-value")
    expect(all).not.toContain("ghp_abc")
  })

  test("close aborts busy sessions and flushes", async () => {
    const s = await setup()
    const e = s.fake.dm(OWNER, "long job")
    await s.fake.inject(e)
    await flush()
    const session = s.session(e.thread)
    await s.connector.close()
    expect(session.calls.map((c) => c.op)).toContain("abort")
    expect(s.backend.closed).toBe(true)
    expect(await s.fake.inject(s.fake.dm(OWNER, "after"))).toBeUndefined()
  })
})
