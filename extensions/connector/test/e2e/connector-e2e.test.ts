/**
 * End to end without network: the fake chat adapter, the real connector and rpc pool, and a fake
 * `amira --rpc` child process speaking the JSONL protocol.
 */
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import { createFakeAdapter, type FakeAdapter } from "../../src/adapters/fake/index.ts"
import { type Connector, createConnector } from "../../src/core/connector.ts"
import type { Card, StreamView } from "../../src/core/types.ts"
import { RpcPool } from "../../src/sessions/rpc-pool.ts"
import { FileChatLog } from "../../src/store/chat-log.ts"
import { FileConfigSource, writeConfig } from "../../src/store/config.ts"
import { connectorPaths } from "../../src/store/paths.ts"
import { ThreadStore } from "../../src/store/threads.ts"
import { eventually, FAKE_AMIRA_ARGV, readFakeLog, warmUp } from "../helpers/fake-amira.ts"
import { ALICE, BOB, OWNER, sandbox, testConfig } from "../helpers/fixtures.ts"
import { installTestHostProcess } from "../helpers/host-process.ts"

installTestHostProcess()
setDefaultTimeout(60_000)
beforeAll(warmUp)

interface Rig {
  fake: FakeAdapter
  connector: Connector
  pool: RpcPool
  threads: ThreadStore
  logFile: string
  cwd: string
  idle: { minutes: number }
  finishes(): { view: StreamView; final: { outcome: string } }[]
}

let rig: Rig | undefined
let box: ReturnType<typeof sandbox> | undefined
afterEach(async () => {
  await rig?.connector.close()
  rig = undefined
  box?.cleanup()
  box = undefined
})

async function start(): Promise<Rig> {
  box = sandbox()
  const { home, cwd, root } = box
  writeConfig(home, testConfig(cwd))
  const config = new FileConfigSource(home)
  const logFile = path.join(root, "amira.log")
  const idle = { minutes: 15 }
  const pool = new RpcPool({
    amiraArgv: FAKE_AMIRA_ARGV,
    maxChildren: () => config.current().sessions.maxChildren,
    idleMinutes: () => idle.minutes,
    env: { FAKE_AMIRA_LOG: logFile },
    reapIntervalMs: 0,
    startupTimeoutMs: 60_000,
  })
  const fake = createFakeAdapter()
  const threads = new ThreadStore(connectorPaths(home).threads)
  const connector = createConnector({
    adapter: fake,
    backend: pool,
    config,
    store: { threads, chatLog: new FileChatLog(home) },
  })
  await fake.start((e) => connector.onInbound(e), new AbortController().signal)
  rig = {
    fake,
    connector,
    pool,
    threads,
    logFile,
    cwd,
    idle,
    finishes: () =>
      fake.ops.filter((o) => o.op === "stream.finish") as unknown as {
        view: StreamView
        final: { outcome: string }
      }[],
  }
  return rig
}

describe("e2e with a fake amira child", () => {
  test("a DM gets a complete streamed reply", async () => {
    const r = await start()
    const e = r.fake.dm(OWNER, "hello there")
    await r.fake.inject(e)
    await eventually(() => r.finishes().length === 1, "reply finished", 20_000)
    const fin = r.finishes()[0]!
    expect(fin.final.outcome).toBe("done")
    // The child echoes the prompt it got: the envelope with the sender.
    expect(fin.view.text).toStartWith('Echo: <chat-message platform="fake" chat="direct message"')
    const launch = readFakeLog(r.logFile).find((x) => x.kind === "start")!
    expect(launch.argv).toEqual(["--rpc", "-C", r.cwd])
    expect(launch.child).toBe("1")
    expect(r.threads.get(e.thread)?.sessionId).toMatch(/^s_/)
  })

  test("a group @ opens a thread; follow-ups in it need no @", async () => {
    const r = await start()
    const root = r.fake.group("proj", ALICE, "run the build", { mention: true })
    await r.fake.inject(root)
    await eventually(() => r.finishes().length === 1, "first reply", 20_000)
    const open = r.fake.ops.find((o) => o.op === "stream.open") as { opts: unknown }
    expect(open.opts).toEqual({ replyTo: root.msg.id, inThread: true })

    await r.fake.inject(r.fake.group("proj", BOB, "not allowed to drive", { root: root.msg.id }))
    await r.fake.inject(r.fake.group("proj", ALICE, "now lint", { root: root.msg.id }))
    await eventually(() => r.finishes().length === 2, "second reply", 20_000)
    const prompts = readFakeLog(r.logFile).filter((x) => x.cmd === "prompt")
    expect(prompts).toHaveLength(2)
    expect(prompts[1]!.display).toEqual({ text: "now lint" })
    // one child served the whole thread
    expect(readFakeLog(r.logFile).filter((x) => x.kind === "start")).toHaveLength(1)
  })

  test("approval buttons answer the child's ui.request with the right value", async () => {
    const r = await start()
    const e = r.fake.dm(OWNER, "clean up [[approve]]")
    await r.fake.inject(e)
    await eventually(() => r.connector.approvals.list().length === 1, "approval card", 20_000)
    const card = r.fake.sent.find(
      (m) => typeof m.content === "object" && "title" in m.content && m.content.title === "Allow bash?",
    )!
    const id = (card.content as Card).actions![1]!.value!
    expect((card.content as Card).actions![1]!.id).toBe("always")
    const denied = await r.fake.inject(r.fake.click(card.msg, ALICE, "always", id))
    expect(denied?.toast?.text).toBe("Only approvers can approve this.")
    const reply = await r.fake.inject(r.fake.click(card.msg, OWNER, "always", id))
    expect(reply?.toast?.text).toBe("Approved")
    await eventually(() => r.finishes().length === 1, "turn finished", 20_000)
    const respond = readFakeLog(r.logFile).find((x) => x.cmd === "ui.respond")!
    expect(respond.value).toBe("always")
    expect(r.finishes()[0]!.view.text).toBe('approved="always"')
  })

  test("stopping the connector aborts a busy child and closes it", async () => {
    const r = await start()
    await r.fake.inject(r.fake.dm(OWNER, "long job [[slow]]"))
    await eventually(() => r.pool.active().some((a) => a.busy), "busy child", 20_000)
    await r.connector.close()
    const log = readFakeLog(r.logFile)
    expect(log.some((x) => x.cmd === "abort")).toBe(true)
    expect(log.some((x) => x.kind === "exit")).toBe(true)
    expect(r.pool.active()).toHaveLength(0)
    rig = undefined
  })

  test("after an idle reap the next message resumes the same session", async () => {
    const r = await start()
    const e = r.fake.dm(OWNER, "first")
    await r.fake.inject(e)
    await eventually(() => r.finishes().length === 1, "first reply", 20_000)
    const sessionId = r.threads.get(e.thread)!.sessionId!
    r.idle.minutes = 0
    await r.pool.reap()
    expect(r.pool.active()).toHaveLength(0)
    r.idle.minutes = 15
    await r.fake.inject(r.fake.dm(OWNER, "second"))
    await eventually(() => r.finishes().length === 2, "second reply", 20_000)
    const starts = readFakeLog(r.logFile).filter((x) => x.kind === "start")
    expect(starts).toHaveLength(2)
    expect(starts[1]!.argv).toEqual(["--rpc", "-C", r.cwd, "--resume", sessionId])
    expect(r.threads.get(e.thread)!.sessionId).toBe(sessionId)
  })

  test("a crashed child posts an error card; the next message resumes", async () => {
    const r = await start()
    const e = r.fake.dm(OWNER, "boom [[crash]]")
    await r.fake.inject(e)
    await eventually(
      () =>
        r.fake.sent.some(
          (m) =>
            typeof m.content === "object" &&
            "title" in m.content &&
            m.content.title === "The session stopped",
        ),
      "error card",
      20_000,
    )
    const sessionId = r.threads.get(e.thread)!.sessionId!
    await r.fake.inject(r.fake.dm(OWNER, "again"))
    await eventually(
      () => r.finishes().filter((f) => f.final.outcome === "done").length === 1,
      "reply",
      20_000,
    )
    expect(readFakeLog(r.logFile).filter((x) => x.kind === "start")[1]!.argv).toContain(sessionId)
  })
})
