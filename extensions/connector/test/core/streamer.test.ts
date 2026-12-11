import { describe, expect, test } from "bun:test"
import { createFakeAdapter, type FakeAdapterOptions } from "../../src/adapters/fake/index.ts"
import {
  EDIT_INTERVAL_MS,
  NATIVE_INTERVAL_MS,
  renderView,
  Streamer,
  taskTitle,
} from "../../src/core/streamer.ts"
import type { Exposure, StreamView } from "../../src/core/types.ts"
import type { SessionEvent } from "../../src/sessions/backend.ts"
import { FakeClock } from "../helpers/fake-clock.ts"

const THREAD = "fake:ws:g:root"
const delta = (text: string): SessionEvent => ({ type: "message.delta", data: { kind: "text", text } })

function setup(opts: FakeAdapterOptions = {}, exposure: Exposure = "summary") {
  const clock = new FakeClock()
  const fake = createFakeAdapter({ now: () => clock.now(), ...opts })
  const streamer = new Streamer({
    adapter: fake,
    thread: THREAD,
    post: { replyTo: "in_1", inThread: true },
    exposure,
    clock,
  })
  const count = (op: string) => fake.ops.filter((o) => o.op === op).length
  return { clock, fake, streamer, count }
}

describe("streamer: native", () => {
  test("opens at turn start, throttles updates, sends only the latest snapshot", async () => {
    const { clock, fake, streamer, count } = setup()
    await streamer.start()
    expect(fake.ops[0]).toMatchObject({ op: "stream.open", opts: { replyTo: "in_1", inThread: true } })
    for (const word of ["a", "b", "c", "d"]) streamer.onEvent(delta(word))
    await clock.advance(NATIVE_INTERVAL_MS - 1)
    expect(count("stream.update")).toBe(0)
    await clock.advance(1)
    expect(count("stream.update")).toBe(1)
    const update = fake.ops.find((o) => o.op === "stream.update") as { view: StreamView }
    expect(update.view.text).toBe("abcd")
    // no change, no update
    await clock.advance(NATIVE_INTERVAL_MS * 3)
    expect(count("stream.update")).toBe(1)
    await streamer.finish("done")
    const fin = fake.ops.at(-1) as {
      op: string
      view: StreamView
      final: { outcome: string; summary: string }
    }
    expect(fin.op).toBe("stream.finish")
    expect(fin.view.text).toBe("abcd")
    expect(fin.final).toEqual({ outcome: "done", summary: "abcd" })
  })

  test("tool tasks with summary titles; full exposure adds details", async () => {
    const { fake, streamer } = setup({}, "full")
    await streamer.start()
    streamer.onEvent({
      type: "tool.execute.start",
      data: { toolCallId: "c1", name: "bash", args: { command: "ls -la" } },
    })
    streamer.onEvent({
      type: "tool.execute.end",
      data: {
        toolCallId: "c1",
        name: "bash",
        result: { content: [{ type: "text", text: "file1\nTOKEN=abcdefgh123" }] },
      },
    })
    streamer.onEvent({
      type: "tool.execute.start",
      data: { toolCallId: "c2", name: "edit", args: { path: "a.ts" } },
    })
    streamer.onEvent({
      type: "tool.execute.end",
      data: { toolCallId: "c2", name: "edit", result: { isError: true, content: [] } },
    })
    await streamer.finish("done")
    const fin = fake.ops.at(-1) as { view: StreamView }
    expect(fin.view.tasks.map((t) => [t.title, t.state])).toEqual([
      ["bash · ls -la", "done"],
      ["edit · a.ts", "error"],
    ])
    expect(fin.view.tasks[0]!.detail).toContain("file1")
    expect(fin.view.tasks[0]!.detail).not.toContain("abcdefgh123")
  })

  test("summary exposure has no tool output", async () => {
    const { fake, streamer } = setup()
    await streamer.start()
    streamer.onEvent({
      type: "tool.execute.start",
      data: { toolCallId: "c1", name: "read", args: { path: "x" } },
    })
    streamer.onEvent({
      type: "tool.execute.end",
      data: { toolCallId: "c1", name: "read", result: { content: [{ type: "text", text: "secret file" }] } },
    })
    await streamer.finish("done")
    expect(JSON.stringify(fake.ops)).not.toContain("secret file")
  })

  test("rolls over before the 10-minute limit", async () => {
    const { clock, fake, streamer, count } = setup()
    await streamer.start()
    streamer.onEvent(delta("part one "))
    await clock.advance(9 * 60_000 - 1000)
    streamer.onEvent(delta("part two"))
    await clock.advance(1000)
    expect(count("stream.open")).toBe(2)
    const first = fake.ops.find((o) => o.op === "stream.finish") as {
      view: StreamView
      final: { outcome: string; summary: string }
    }
    expect(first.final).toEqual({ outcome: "continued", summary: "(continued below)" })
    expect(first.view.text).toBe("part one part two")
    await streamer.finish("done")
    const last = fake.ops.at(-1) as { op: string; view: StreamView }
    expect(last.op).toBe("stream.finish")
    expect(last.view.text).toBe("")
  })

  test("rolls over at the time limit while idle (waiting for approval), not at the next event", async () => {
    const { clock, fake, streamer, count } = setup()
    await streamer.start()
    streamer.onEvent(delta("asking first"))
    streamer.onEvent({ type: "ui.request", data: { source: "approval" } })
    await clock.advance(NATIVE_INTERVAL_MS)
    expect(count("stream.update")).toBe(1)
    // No events for 12 minutes: the stream is closed and reopened before Feishu's 10 minutes.
    await clock.advance(12 * 60_000)
    expect(count("stream.open")).toBe(2)
    const closed = fake.ops.find((o) => o.op === "stream.finish") as { view: StreamView }
    expect(closed.view.text).toBe("asking first")
    streamer.onEvent({ type: "ui.resolved", data: {} })
    streamer.onEvent(delta("the answer"))
    await streamer.finish("done")
    const last = fake.ops.at(-1) as { op: string; view: StreamView; final: { outcome: string } }
    expect(last.op).toBe("stream.finish")
    expect(last.view.text).toBe("the answer")
    expect(last.final.outcome).toBe("done")
  })

  test("a roll-over whose close is rejected continues in a new message with what was never shown", async () => {
    const { clock, fake, streamer, count } = setup()
    await streamer.start()
    streamer.onEvent(delta("shown "))
    await clock.advance(NATIVE_INTERVAL_MS)
    expect(count("stream.update")).toBe(1)
    await clock.advance(9 * 60_000 - 2 * NATIVE_INTERVAL_MS)
    // The platform rejects both the next update and the closing one (it closed the stream).
    fake.failNext("forbidden", undefined, "stream.update")
    fake.failNext("forbidden", undefined, "stream.finish")
    streamer.onEvent(delta("not yet shown"))
    await clock.advance(60_000)
    expect(count("stream.open")).toBe(2)
    const second = fake.ops.filter((o) => o.op === "stream.open").at(-1) as { view: StreamView }
    expect(second.view.text).toBe("not yet shown")
    streamer.onEvent(delta(" and the end"))
    await streamer.finish("done")
    const last = fake.ops.at(-1) as { op: string; view: StreamView; final: { outcome: string } }
    expect(last.op).toBe("stream.finish")
    expect(last.view.text).toBe("not yet shown and the end")
    expect(last.final.outcome).toBe("done")
  })

  test("rolls over at 30k characters in one element, carrying only the unsent part", async () => {
    const { clock, fake, streamer, count } = setup()
    await streamer.start()
    streamer.onEvent(delta("x".repeat(30_000)))
    streamer.onEvent(delta("tail"))
    await clock.advance(NATIVE_INTERVAL_MS)
    expect(count("stream.open")).toBe(2)
    const closed = fake.ops.find((o) => o.op === "stream.finish") as { view: StreamView }
    expect(closed.view.text.length).toBe(30_000)
    const update = fake.ops.filter((o) => o.op === "stream.update").at(-1) as { view: StreamView }
    expect(update.view.text).toBe("tail")
    await streamer.finish("done")
    expect(streamer.messages).toHaveLength(2)
  })

  test("backs off after a rate limit, merging snapshots", async () => {
    const { clock, fake, streamer, count } = setup()
    await streamer.start()
    fake.failNext("rate_limited", 3000, "stream.update")
    streamer.onEvent(delta("a"))
    await clock.advance(NATIVE_INTERVAL_MS)
    expect(count("stream.update")).toBe(0) // failed
    streamer.onEvent(delta("b"))
    streamer.onEvent(delta("c"))
    await clock.advance(2000)
    expect(count("stream.update")).toBe(0) // still backing off
    await clock.advance(1600)
    expect(count("stream.update")).toBe(1)
    expect((fake.ops.find((o) => o.op === "stream.update") as { view: StreamView }).view.text).toBe("abc")
  })

  test("finish retries a rate-limited close", async () => {
    const { clock, fake, streamer } = setup()
    await streamer.start()
    streamer.onEvent(delta("hi"))
    fake.failNext("rate_limited", 500, "stream.finish")
    const done = streamer.finish("done")
    await clock.advance(1000)
    await done
    expect(fake.ops.at(-1)?.op).toBe("stream.finish")
    expect(streamer.done).toBe(true)
  })

  test("aborted and failed turns", async () => {
    const { fake, streamer } = setup()
    await streamer.start()
    streamer.onEvent(delta("partial"))
    await streamer.finish("error", "model overloaded")
    const fin = fake.ops.at(-1) as { view: StreamView; final: { outcome: string; summary: string } }
    expect(fin.final.outcome).toBe("error")
    expect(fin.view.text).toContain("model overloaded")
    expect(fin.final.summary).toStartWith("Failed")
  })

  test("falls back to edits when the stream cannot open", async () => {
    const { fake, streamer } = setup()
    fake.failNext("forbidden", undefined, "stream.open")
    await streamer.start()
    expect(fake.ops[0]?.op).toBe("post")
    streamer.onEvent(delta("x"))
    await streamer.finish("done")
    expect(fake.ops.at(-1)?.op).toBe("edit")
  })
})

describe("streamer: edit", () => {
  test("placeholder then throttled edits at the edit interval", async () => {
    const { clock, fake, streamer, count } = setup({ capabilities: { stream: "edit" } })
    expect(streamer.mode).toBe("edit")
    await streamer.start()
    expect(fake.ops[0]?.op).toBe("post")
    streamer.onEvent(delta("a"))
    await clock.advance(NATIVE_INTERVAL_MS)
    expect(count("edit")).toBe(0)
    await clock.advance(EDIT_INTERVAL_MS - NATIVE_INTERVAL_MS)
    expect(count("edit")).toBe(1)
  })

  test("rolls over to a new message before the 20-edit limit", async () => {
    const { clock, fake, streamer, count } = setup({ capabilities: { stream: "edit" } })
    await streamer.start()
    for (let i = 0; i < 25; i++) {
      streamer.onEvent(delta(`${i} `))
      await clock.advance(EDIT_INTERVAL_MS)
    }
    await streamer.finish("done")
    expect(count("post")).toBe(2)
    for (const m of fake.sent) expect(m.edits).toBeLessThanOrEqual(20)
    expect(fake.sent[0]!.edits).toBe(19) // 18 updates + the closing "continued" edit
    const all = fake.sent.map((m) => fake.textOf(m)).join(" ")
    for (let i = 0; i < 25; i++) expect(all).toContain(`${i} `)
  })

  test("without cards everything is plain text", async () => {
    const { fake, streamer } = setup({ capabilities: { stream: "edit", cards: false } })
    await streamer.start()
    streamer.onEvent(delta("**hi**"))
    await streamer.finish("done")
    for (const m of fake.sent) expect(typeof m.content).toBe("string")
  })
})

describe("streamer: none and link-only", () => {
  test("stream none posts once at the end", async () => {
    const { clock, fake, streamer } = setup({ capabilities: { stream: "none" } })
    await streamer.start()
    streamer.onEvent(delta("hello"))
    await clock.advance(10_000)
    expect(fake.ops).toHaveLength(0)
    await streamer.finish("done")
    expect(fake.ops.map((o) => o.op)).toEqual(["post"])
    expect(fake.textOf(fake.sent[0]!)).toContain("hello")
  })

  test("adapters without edit or openStream degrade to none", () => {
    const { streamer } = setup({ without: ["edit", "openStream"] })
    expect(streamer.mode).toBe("none")
  })

  test("long final replies are cut and attached", async () => {
    const { fake, streamer } = setup({ capabilities: { stream: "none", maxTextLength: 1000 } })
    await streamer.start()
    streamer.onEvent(delta("y".repeat(5000)))
    await streamer.finish("done")
    expect(fake.ops.map((o) => o.op)).toEqual(["upload", "post"])
    expect(fake.textOf(fake.sent.at(-1)!)).toContain("The full reply is attached")
    expect(fake.textOf(fake.sent.at(-1)!).length).toBeLessThan(1100)
  })

  test("link-only posts one summary line and never streams", async () => {
    const { clock, fake, streamer } = setup({}, "link-only")
    expect(streamer.mode).toBe("summary")
    await streamer.start()
    streamer.onEvent({
      type: "tool.execute.start",
      data: { toolCallId: "c", name: "bash", args: { command: "cat secrets" } },
    })
    streamer.onEvent(delta("z".repeat(500)))
    await clock.advance(12_000)
    await streamer.finish("done")
    expect(fake.ops.map((o) => o.op)).toEqual(["post"])
    const text = fake.textOf(fake.sent[0]!)
    expect(text).toStartWith("Done · 12s")
    expect(text).not.toContain("cat secrets")
    expect(text.length).toBeLessThan(330)
  })
})

describe("rendering", () => {
  test("task titles pick the telling argument and redact it", () => {
    expect(taskTitle("bash", { command: "echo sk-abcdefghijklmnopqrstuv" })).toBe("bash · echo [redacted]")
    expect(taskTitle("glob", {})).toBe("glob")
  })
  test("views render as cards or text", () => {
    const view = {
      text: "done",
      tasks: [{ id: "1", title: "bash · ls", state: "done" as const }],
      status: "Writing…",
    }
    const card = renderView(view, { cards: true })
    expect(typeof card).toBe("object")
    expect(renderView(view, { cards: false })).toBe("Writing…\n\n✓ bash · ls\n\ndone")
  })
})
