/**
 * The hub end to end with the real wiring (wiring.ts): the core's createConnector, stores and
 * RpcPool with a fake `amira --rpc` child, and the core's fake chat adapter in place of Feishu.
 * Everything a TUI or CLI does goes through hub IPC (hubCall), as it would in real use.
 */
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import { createFakeAdapter, type FakeAdapter } from "../../src/adapters/fake/index.ts"
import type { Card, StreamView } from "../../src/core/types.ts"
import { hubCall } from "../../src/hub/client.ts"
import { Hub } from "../../src/hub/daemon.ts"
import type { HubEvent, HubStatus, HubWatchResult } from "../../src/hub/protocol.ts"
import type { ClaimResult, HubThreadInfo, PendingPair } from "../../src/hub/results.ts"
import { readConfig, readHubInfo } from "../../src/hub/store.ts"
import { defaultHubFactories } from "../../src/hub/wiring.ts"
import type { ConnectorConfig } from "../../src/store/schema.ts"
import { eventually, FAKE_AMIRA_ARGV, readFakeLog, warmUp } from "../helpers/fake-amira.ts"
import { installTestHostProcess } from "../helpers/host-process.ts"
import { type CaughtError, configure, fail, hubOptions, sandbox } from "./helpers.ts"

setDefaultTimeout(60_000)

const OWNER = { platform: "fake", userId: "owner", name: "Owner" }
const STRANGER = { platform: "fake", userId: "carol", name: "Carol" }

interface Rig {
  fake: FakeAdapter
  home: string
  cwd: string
  logFile: string
  finishes(): { view: StreamView; final: { outcome: string } }[]
}

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
})

beforeAll(async () => {
  installTestHostProcess()
  await warmUp()
})

async function start(): Promise<Rig> {
  const h = sandbox()
  configure(h.home, h.cwd, (c) => {
    c.owner = "fake:owner"
    c.allowFrom = ["fake:owner"]
  })
  const fake = createFakeAdapter()
  const logFile = path.join(h.root, "amira.log")
  const factories = defaultHubFactories({
    amiraArgv: FAKE_AMIRA_ARGV,
    pool: { env: { FAKE_AMIRA_LOG: logFile }, reapIntervalMs: 0, startupTimeoutMs: 60_000 },
  })
  const hub = new Hub({ ...hubOptions(h.home).options, ...factories, createAdapter: () => fake })
  await hub.start()
  cleanup = async () => {
    await hub.stop()
    h.cleanup()
  }
  return {
    fake,
    home: h.home,
    cwd: h.cwd,
    logFile,
    finishes: () =>
      fake.ops.filter((o) => o.op === "stream.finish") as unknown as {
        view: StreamView
        final: { outcome: string }
      }[],
  }
}

async function watchFor(home: string, pick: (e: HubEvent) => boolean, timeoutMs = 10_000): Promise<HubEvent> {
  let cursor = 0
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const r = await hubCall<HubWatchResult>(home, { op: "watch", sinceSeq: cursor, timeoutMs: 1000 })
    cursor = r.cursor
    if ("events" in r) {
      const hit = r.events.find(pick)
      if (hit) return hit
    }
  }
  throw new Error("Timed out waiting for a hub event")
}

describe("hub + real wiring + fake amira child", () => {
  test("a DM is answered; threads, status, tail, release and claims go through IPC", async () => {
    const r = await start()
    const dm = r.fake.dm(OWNER, "hello there")
    await r.fake.inject(dm)
    await eventually(() => r.finishes().length === 1, "reply", 20_000)
    expect(r.finishes()[0]!.final.outcome).toBe("done")
    expect(r.finishes()[0]!.view.text).toStartWith("Echo: <chat-message")
    const launch = readFakeLog(r.logFile).find((x) => x.kind === "start")!
    // Chat sessions get the same permissions as the local TUI: no --permission-mode.
    expect(launch.argv).toEqual(["--rpc", "-C", r.cwd])

    const { threads } = await hubCall<{ threads: HubThreadInfo[] }>(r.home, { op: "threads.list" })
    const info = threads.find((t) => t.thread === dm.thread)!
    expect(info.chatType).toBe("dm")
    expect(info.sessionId).toMatch(/^s_/)
    const status = await hubCall<HubStatus>(r.home, { op: "status" })
    expect(status.state).toBe("running")
    expect(status.sessions.active).toBeGreaterThanOrEqual(1)
    const tail = await hubCall<{ entries: { kind: string }[] }>(r.home, {
      op: "thread.tail",
      thread: dm.thread,
    })
    expect(tail.entries.map((e) => e.kind)).toContain("assistant")

    // Text from the TUI's thread page goes to the same session; only the reply reaches the chat.
    await hubCall(r.home, { op: "thread.send", thread: dm.thread, text: "from the terminal" })
    await eventually(() => r.finishes().length === 2, "local reply", 20_000)
    expect(r.finishes()[1]!.view.text).toStartWith('Echo: <local-message from="owner"')
    expect(readFakeLog(r.logFile).filter((x) => x.kind === "start")).toHaveLength(1)

    await hubCall(r.home, { op: "thread.release", thread: dm.thread })
    await eventually(() => readFakeLog(r.logFile).some((x) => x.kind === "exit"), "child released", 10_000)
    const err = await hubCall(r.home, { op: "thread.stop", thread: "fake:ws:nope:dm" }).then(
      fail,
      (e: CaughtError) => e,
    )
    expect(err.code).toBe("not_found")

    // The next message resumes the released session.
    await r.fake.inject(r.fake.dm(OWNER, "again"))
    await eventually(() => r.finishes().length === 3, "second reply", 20_000)
    const starts = readFakeLog(r.logFile).filter((x) => x.kind === "start")
    expect(starts[1]!.argv).toEqual(["--rpc", "-C", r.cwd, "--resume", info.sessionId!])

    // The core gate owns claims: the code it hands out makes a DM sender the owner.
    const { code } = await hubCall<ClaimResult>(r.home, { op: "claim.create" })
    await r.fake.inject(r.fake.dm({ platform: "fake", userId: "alice", name: "Alice" }, code))
    await eventually(() => readConfig(r.home)?.owner === "fake:alice", "claimed", 5000)
  })

  test("a stranger gets a pairing code; approving it over IPC lets them drive", async () => {
    const r = await start()
    await r.fake.inject(r.fake.dm(STRANGER, "hi bot"))
    const event = await watchFor(r.home, (e) => e.type === "pair.request")
    const code = (event as { code: string }).code
    expect(r.fake.sent.map((m) => r.fake.textOf(m)).join("\n")).toContain(code)
    // The core wrote the request to config.json; by the time watchers see the event, the hub's
    // pair.list and status already include it (no file-watcher debounce in between).
    const { pending } = await hubCall<{ pending: PendingPair[] }>(r.home, { op: "pair.list" })
    expect(pending.map((p) => p.user)).toEqual(["fake:carol"])
    expect((await hubCall<HubStatus>(r.home, { op: "status" })).pendingPairs).toBe(1)

    await hubCall(r.home, { op: "pair.approve", code })
    expect(readConfig(r.home)?.allowFrom).toContain("fake:carol")
    await r.fake.inject(r.fake.dm(STRANGER, "now answer me"))
    await eventually(() => r.finishes().length === 1, "reply to the paired user", 20_000)
  })

  test("a reconnect after a failed connect keeps the session pool open", async () => {
    const h = sandbox()
    configure(h.home, h.cwd, (c) => {
      c.owner = "fake:owner"
      c.allowFrom = ["fake:owner"]
    })
    const fake = createFakeAdapter()
    const logFile = path.join(h.root, "amira.log")
    const factories = defaultHubFactories({
      amiraArgv: FAKE_AMIRA_ARGV,
      pool: { env: { FAKE_AMIRA_LOG: logFile }, reapIntervalMs: 0, startupTimeoutMs: 60_000 },
    })
    let attempts = 0
    const realStart = fake.start.bind(fake)
    fake.start = (onInbound, signal) => {
      // Feishu unreachable on the first attempt (boot before the network is up): the first
      // connector is built, then closed before the retry.
      if (++attempts === 1) return Promise.reject(new Error("network is unreachable"))
      return realStart(onInbound, signal)
    }
    const hub = new Hub({
      ...hubOptions(h.home).options,
      ...factories,
      retryMs: 50,
      createAdapter: () => fake,
    })
    await hub.start()
    cleanup = async () => {
      await hub.stop()
      h.cleanup()
    }
    await eventually(() => readHubInfo(h.home)?.status === "running", "reconnected", 10_000)
    expect(attempts).toBe(2)
    await fake.inject(fake.dm(OWNER, "hello after the retry"))
    const finishes = () =>
      fake.ops.filter((o) => o.op === "stream.finish") as unknown as { final: { outcome: string } }[]
    await eventually(() => finishes().length === 1, "reply", 20_000)
    expect(finishes()[0]!.final.outcome).toBe("done")
  })

  test("an approval card click answers the child; config.patch reaches the pool", async () => {
    const r = await start()
    const dm = r.fake.dm(OWNER, "clean up [[approve]]")
    await r.fake.inject(dm)
    const isCard = (m: FakeAdapter["sent"][number]) => typeof m.content === "object" && "title" in m.content
    await eventually(() => r.fake.sent.some(isCard), "approval card", 20_000)
    expect((await hubCall<HubStatus>(r.home, { op: "status" })).pendingApprovals).toBe(1)
    const card = r.fake.sent.find(isCard)!
    const always = (card.content as Card).actions!.find((a) => a.id === "always")!
    const reply = await r.fake.inject(r.fake.click(card.msg, OWNER, "always", always.value))
    expect(reply?.toast?.text).toBe("Approved")
    await eventually(() => r.finishes().length === 1, "turn finished", 20_000)
    expect(readFakeLog(r.logFile).find((x) => x.cmd === "ui.respond")!.value).toBe("always")

    // A config change made over IPC (as the TUI does) reaches the pool's next child.
    const { config } = await hubCall<{ config: ConnectorConfig }>(r.home, { op: "config.get" })
    await hubCall(r.home, { op: "config.patch", rev: config.rev, patch: { sessions: { model: "m-test" } } })
    await hubCall(r.home, { op: "thread.reset", thread: dm.thread })
    await r.fake.inject(r.fake.dm(OWNER, "fresh start"))
    await eventually(() => r.finishes().length === 2, "reply after reset", 20_000)
    const last = readFakeLog(r.logFile)
      .filter((x) => x.kind === "start")
      .at(-1)!
    expect(last.argv).toEqual(["--rpc", "-C", r.cwd, "-m", "m-test"])
  })
})
