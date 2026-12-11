import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import type { SessionEvent } from "../../src/sessions/backend.ts"
import { SessionError } from "../../src/sessions/backend.ts"
import { HUB_PID_ENV, watchHub } from "../../src/sessions/hub-watchdog.ts"
import { childArgv, childEnv, RpcPool } from "../../src/sessions/rpc-pool.ts"
import { eventually, FAKE_AMIRA_ARGV, readFakeLog, warmUp } from "../helpers/fake-amira.ts"
import { FakeClock } from "../helpers/fake-clock.ts"
import { sandbox } from "../helpers/fixtures.ts"
import { installTestHostProcess } from "../helpers/host-process.ts"

installTestHostProcess()
// The first child start on Windows can take seconds (cold Bun, the command worker, scanners).
setDefaultTimeout(60_000)
beforeAll(warmUp)

let box: ReturnType<typeof sandbox>
let pool: RpcPool | undefined
afterEach(async () => {
  await pool?.close()
  pool = undefined
  box?.cleanup()
})

function makePool(opts: Partial<ConstructorParameters<typeof RpcPool>[0]> = {}) {
  box = sandbox()
  const logFile = path.join(box.root, "amira.log")
  pool = new RpcPool({
    amiraArgv: FAKE_AMIRA_ARGV,
    maxChildren: 2,
    idleMinutes: 15,
    env: { FAKE_AMIRA_LOG: logFile },
    reapIntervalMs: 0,
    startupTimeoutMs: 20_000,
    ...opts,
  })
  return { pool, logFile, cwd: box.cwd }
}

function collect(session: { onEvent(fn: (e: SessionEvent) => void): () => void }) {
  const events: SessionEvent[] = []
  session.onEvent((e) => events.push(e))
  return events
}

describe("child command line", () => {
  test("never passes --permission-mode", () => {
    expect(childArgv(["amira"], "/w")).toEqual(["amira", "--rpc", "-C", "/w"])
    expect(childArgv(["amira"], "/w", "s_1", "openai/x")).toEqual([
      "amira",
      "--rpc",
      "-C",
      "/w",
      "--resume",
      "s_1",
      "-m",
      "openai/x",
    ])
  })

  test("the child env drops the bot credentials and names the hub", () => {
    const env = childEnv(
      {
        PATH: "/bin",
        AMIRA_CONNECTOR_LARK_APP_ID: "cli_x",
        AMIRA_CONNECTOR_LARK_APP_SECRET: "s3cret",
        AMIRA_CONNECTOR_DEBUG: "1",
      },
      "fake:ws:t:dm",
      4242,
    )
    expect(env).toEqual({
      PATH: "/bin",
      AMIRA_CONNECTOR_DEBUG: "1",
      AMIRA_CONNECTOR_CHILD: "1",
      AMIRA_CONNECTOR_THREAD: "fake:ws:t:dm",
      [HUB_PID_ENV]: "4242",
    })
  })
})

describe("hub watchdog", () => {
  test("calls onGone once when the hub PID has gone", async () => {
    let alive = true
    let gone = 0
    const stop = watchHub({ pid: 4242, intervalMs: 5, isAlive: () => alive, onGone: () => gone++ })
    try {
      await Bun.sleep(30)
      expect(gone).toBe(0)
      alive = false
      await eventually(() => gone === 1, "onGone", 1000)
      await Bun.sleep(30)
      expect(gone).toBe(1)
    } finally {
      stop()
    }
  })
})

describe("rpc pool", () => {
  test("starts a child per thread with the connector env, and reuses it", async () => {
    const { pool, logFile, cwd } = makePool({ model: "fake/m" })
    const a = await pool.acquire("fake:ws:c:1", { cwd })
    expect(a.sessionId).toMatch(/^s_/)
    expect(await pool.acquire("fake:ws:c:1", { cwd })).toBe(a)
    const start = readFakeLog(logFile).find((e) => e.kind === "start")!
    expect(start.argv).toEqual(["--rpc", "-C", cwd, "-m", "fake/m"])
    expect(start.argv).not.toContain("--permission-mode")
    expect(start.child).toBe("1")
    expect(start.thread).toBe("fake:ws:c:1")
    expect(path.resolve(start.cwd!)).toBe(path.resolve(cwd))
    expect(pool.active()).toHaveLength(1)
  })

  test("prompt runs a turn; busy tracks it; display goes along", async () => {
    const { pool, cwd, logFile } = makePool()
    const s = await pool.acquire("fake:ws:c:1", { cwd })
    const events = collect(s)
    await s.prompt("hello", "hi there")
    expect(s.busy).toBe(true)
    await eventually(() => events.some((e) => e.type === "turn.end"), "turn end")
    expect(s.busy).toBe(false)
    const text = events
      .filter((e) => e.type === "message.delta")
      .map((e) => e.data.text)
      .join("")
    expect(text).toBe("Echo: hello")
    expect(events.every((e) => e.sessionId === s.sessionId)).toBe(true)
    expect(readFakeLog(logFile).find((e) => e.cmd === "prompt")?.display).toEqual({ text: "hi there" })
  })

  test("prompt while busy is a busy error; steer queues", async () => {
    const { pool, cwd } = makePool()
    const s = await pool.acquire("fake:ws:c:1", { cwd })
    await s.prompt("[[slow]]")
    const err = await s.prompt("again").catch((e) => e)
    expect(err).toBeInstanceOf(SessionError)
    expect((err as SessionError).code).toBe("busy")
    expect(await s.steer("more")).toEqual({ queued: true })
    await s.abort()
  })

  test("a resume that fails starts a fresh session", async () => {
    const { pool, cwd } = makePool()
    const ok = await pool.acquire("fake:ws:c:1", { cwd, resume: "s_keep" })
    expect(ok.sessionId).toBe("s_keep")
    expect(ok.resumeFailed).toBeFalsy()
    const fresh = await pool.acquire("fake:ws:c:2", { cwd, resume: "missing_1" })
    expect(fresh.sessionId).not.toBe("missing_1")
    expect(fresh.resumeFailed).toBe(true)
  })

  test("full: the longest idle child makes room", async () => {
    const { pool, cwd } = makePool({ maxChildren: 1 })
    const a = await pool.acquire("fake:ws:c:a", { cwd })
    const events = collect(a)
    const b = await pool.acquire("fake:ws:c:b", { cwd })
    expect(b).not.toBe(a)
    await eventually(() => events.some((e) => e.type === "connector.closed"), "evicted")
    expect(events.find((e) => e.type === "connector.closed")?.data.reason).toBe("evicted")
    expect(pool.active().map((x) => x.thread)).toEqual(["fake:ws:c:b"])
  })

  test("full and all working: FIFO queue, served when a turn ends", async () => {
    const { pool, cwd } = makePool({ maxChildren: 1 })
    const a = await pool.acquire("fake:ws:c:a", { cwd })
    await a.prompt("[[slow]]")
    const queued: number[] = []
    const waiting = pool.acquire("fake:ws:c:b", { cwd, onQueued: (n) => queued.push(n) })
    expect(queued).toEqual([0])
    expect(pool.queued()).toBe(1)
    await Bun.sleep(50)
    await a.abort()
    const b = await waiting
    expect(b.thread).toBe("fake:ws:c:b")
    expect(pool.queued()).toBe(0)
  })

  test("a waiter can give up", async () => {
    const { pool, cwd } = makePool({ maxChildren: 1 })
    const a = await pool.acquire("fake:ws:c:a", { cwd })
    await a.prompt("[[slow]]")
    const ac = new AbortController()
    const waiting = pool.acquire("fake:ws:c:b", { cwd, signal: ac.signal })
    ac.abort()
    expect(((await waiting.catch((e) => e)) as SessionError).code).toBe("aborted")
    expect(pool.queued()).toBe(0)
    await a.abort()
  })

  test("idle children are reaped; working ones and open questions are kept", async () => {
    const clock = new FakeClock()
    const { pool, cwd } = makePool({ clock, idleMinutes: 15 })
    const idle = await pool.acquire("fake:ws:c:idle", { cwd })
    const asking = await pool.acquire("fake:ws:c:ask", { cwd })
    const askEvents = collect(asking)
    const idleEvents = collect(idle)
    await asking.prompt("[[approve]]")
    await eventually(() => askEvents.some((e) => e.type === "ui.request"), "approval asked")
    await clock.advance(16 * 60_000)
    await pool.reap()
    expect(idleEvents.find((e) => e.type === "connector.closed")?.data.reason).toBe("idle")
    expect(pool.active().map((a) => a.thread)).toEqual(["fake:ws:c:ask"])
    const requestId = String(askEvents.find((e) => e.type === "ui.request")!.data.requestId)
    await asking.respond(requestId, true)
    await eventually(() => askEvents.some((e) => e.type === "turn.end"), "turn end")
    expect(
      askEvents
        .filter((e) => e.type === "message.delta")
        .map((e) => e.data.text)
        .join(""),
    ).toBe("approved=true")
    const gone = await asking.respond(requestId, true).catch((e) => e)
    expect((gone as SessionError).code).toBe("not_found")
  })

  test("an unexpected exit is reported, without stderr", async () => {
    const { pool, cwd } = makePool()
    const s = await pool.acquire("fake:ws:c:1", { cwd })
    const events = collect(s)
    await s.prompt("[[crash]]")
    await eventually(() => events.some((e) => e.type === "connector.exit"), "exit event")
    expect(events.find((e) => e.type === "connector.exit")?.data).toEqual({ code: 3 })
    expect(pool.active()).toHaveLength(0)
  })

  test("release closes the child; the next acquire is a new child", async () => {
    const { pool, cwd } = makePool()
    const s = await pool.acquire("fake:ws:c:1", { cwd })
    const events = collect(s)
    await pool.release("fake:ws:c:1")
    expect(events.at(-1)).toMatchObject({ type: "connector.closed", data: { reason: "released" } })
    const again = await pool.acquire("fake:ws:c:1", { cwd, resume: s.sessionId })
    expect(again).not.toBe(s)
    expect(again.sessionId).toBe(s.sessionId)
  })

  test("close aborts busy children, then closes them all", async () => {
    const { pool, cwd, logFile } = makePool()
    const s = await pool.acquire("fake:ws:c:1", { cwd })
    await pool.acquire("fake:ws:c:2", { cwd })
    await s.prompt("[[slow]]")
    await pool.close()
    const log = readFakeLog(logFile)
    expect(log.filter((e) => e.cmd === "abort")).toHaveLength(1)
    expect(log.filter((e) => e.kind === "exit")).toHaveLength(2)
    expect(pool.active()).toHaveLength(0)
    expect(((await pool.acquire("fake:ws:c:3", { cwd }).catch((e) => e)) as SessionError).code).toBe("closed")
  })
})
