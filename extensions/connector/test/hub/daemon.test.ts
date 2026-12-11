import { expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { hubCall } from "../../src/hub/client.ts"
import { Hub, makeClaimCode, normalizeClaimCode } from "../../src/hub/daemon.ts"
import type { HubStatus, HubWatchResult } from "../../src/hub/protocol.ts"
import type { ClaimResult, HubThreadInfo, PendingPair } from "../../src/hub/results.ts"
import { paths, readConfig, readHubInfo } from "../../src/hub/store.ts"
import type { ConnectorConfig } from "../../src/store/schema.ts"
import {
  APP_SECRET,
  type CaughtError,
  configure,
  dm,
  fail,
  hubOptions,
  StubConnector,
  sandbox,
  tick,
} from "./helpers.ts"

async function running(mutate?: (c: ConnectorConfig) => void, over: Parameters<typeof hubOptions>[1] = {}) {
  const h = sandbox()
  configure(h.home, h.cwd, mutate)
  const t = hubOptions(h.home, over)
  const hub = new Hub(t.options)
  await hub.start()
  return {
    ...t,
    h,
    hub,
    call: <T = unknown>(request: Parameters<typeof hubCall>[1]) => hubCall<T>(h.home, request),
    async close() {
      await hub.stop()
      h.cleanup()
    },
  }
}

test("claim codes carry a check: typos are rejected", () => {
  expect(makeClaimCode("482193")).toBe("482193-50")
  expect(normalizeClaimCode(" 482193 50 ")).toBe("482193-50")
  expect(normalizeClaimCode("48219350")).toBe("482193-50")
  expect(normalizeClaimCode("482193-07")).toBeUndefined()
  expect(normalizeClaimCode("hello 482193-50")).toBeUndefined()
})

test("start: hub.json, status over IPC, bot identity recorded in config", async () => {
  const t = await running()
  try {
    const info = readHubInfo(t.h.home)!
    expect(info.status).toBe("running")
    expect(info.token).toMatch(/^[a-f0-9]{64}$/)
    const status = await t.call<HubStatus>({ op: "status" })
    expect(status.state).toBe("running")
    expect(status.platforms[0]).toMatchObject({
      id: "lark",
      health: { state: "connected" },
      bot: { name: "Amira", openId: "ou_bot" },
      collect: "unknown",
    })
    expect(status.sessions).toEqual({ active: 1, busy: 1, queued: 0, max: 4 })
    expect(status.pendingApprovals).toBe(2)
    expect(readConfig(t.h.home)!.platforms.lark).toMatchObject({ botName: "Amira", botOpenId: "ou_bot" })
    // A group message that does not @ the bot proves the group_msg scope.
    t.adapter.inject({ ...dm("hi"), chatType: "group", mentionsBot: false })
    expect((await t.call<HubStatus>({ op: "status" })).platforms[0]!.collect).toBe("all")
  } finally {
    await t.close()
  }
})

test("a second hub on the same home exits with code 3", async () => {
  const t = await running()
  try {
    const second = new Hub(hubOptions(t.h.home).options)
    const error = await second.start().then(fail, (e: CaughtError) => e)
    expect(error.exitCode).toBe(3)
    expect(readHubInfo(t.h.home)!.pid).toBe(process.pid)
  } finally {
    await t.close()
  }
})

test("not configured exits with code 4 and leaves no lock behind", async () => {
  const h = sandbox()
  try {
    const error = await new Hub(hubOptions(h.home).options).start().then(fail, (e: CaughtError) => e)
    expect(error.exitCode).toBe(4)
    expect(existsSync(paths(h.home).lock)).toBe(false)
  } finally {
    h.cleanup()
  }
})

test("auth failure keeps the hub up in auth_failed and retries", async () => {
  const h = sandbox()
  configure(h.home, h.cwd)
  const t = hubOptions(h.home, { authRetryMs: 50 })
  t.adapter.failWith = Object.assign(new Error(`invalid app secret ${APP_SECRET}`), { kind: "auth" })
  const hub = new Hub(t.options)
  try {
    await hub.start()
    const status = await hubCall<HubStatus>(h.home, { op: "status" })
    expect(status.state).toBe("auth_failed")
    expect(status.lastError).toContain("invalid app secret")
    expect(readHubInfo(h.home)!.status).toBe("auth_failed")
    // The secret never reaches hub.log.
    expect(readFileSync(paths(h.home).log, "utf8")).not.toContain(APP_SECRET)
    t.adapter.failWith = undefined
    await tick(200)
    expect((await hubCall<HubStatus>(h.home, { op: "status" })).state).toBe("running")
    expect(t.adapter.starts).toBeGreaterThanOrEqual(2)
  } finally {
    await hub.stop()
    h.cleanup()
  }
})

test("config.patch with a stale rev is a conflict; a valid patch is written and reaches the connector", async () => {
  const t = await running()
  try {
    const { config } = await t.call<{ config: ConnectorConfig }>({ op: "config.get" })
    const stale = await t
      .call({ op: "config.patch", rev: config.rev - 1, patch: {} })
      .then(fail, (e: CaughtError) => e)
    expect(stale.code).toBe("conflict")
    const bad = await t
      .call({ op: "config.patch", rev: config.rev, patch: { defaults: { cwd: "relative" } } })
      .then(fail, (e: CaughtError) => e)
    expect(bad.code).toBe("invalid")
    const ok = await t.call<{ config: ConnectorConfig }>({
      op: "config.patch",
      rev: config.rev,
      patch: { defaults: { exposure: "full" } },
    })
    expect(ok.config.rev).toBe(config.rev + 1)
    expect(ok.config.defaults.exposure).toBe("full")
    expect(readConfig(t.h.home)!.defaults.exposure).toBe("full")
    expect(t.connectors[0]!.configs.at(-1)!.defaults.exposure).toBe("full")
  } finally {
    await t.close()
  }
})

test("an outside edit of config.json is hot-reloaded; a broken edit keeps the old config", async () => {
  const t = await running()
  try {
    const current = readConfig(t.h.home)!
    writeFileSync(
      paths(t.h.home).config,
      JSON.stringify({ ...current, rev: current.rev + 1, allowFrom: ["lark:ou_new"] }),
    )
    await tick(800)
    expect(t.connectors[0]!.configs.at(-1)?.allowFrom).toEqual(["lark:ou_new"])
    writeFileSync(paths(t.h.home).config, "{ broken")
    await tick(800)
    const status = await t.call<HubStatus>({ op: "status" })
    expect(status.lastError).toContain("config.json")
    expect((await t.call<{ config: ConnectorConfig }>({ op: "config.get" })).config.allowFrom).toEqual([
      "lark:ou_new",
    ])
  } finally {
    await t.close()
  }
})

test("thread.send: local text reaches the thread's session; empty, unknown and muted are refused", async () => {
  const t = await running(undefined, { sendWaitMs: 50 })
  try {
    const thread = t.connectors[0]!.threadList[0]!.thread
    expect(await t.call<object>({ op: "thread.send", thread, text: "  run the tests  " })).toEqual({
      ok: true,
    })
    expect(t.connectors[0]!.calls).toEqual([`send ${thread} run the tests`])
    const code = (request: Parameters<typeof t.call>[0]) =>
      t.call(request).then(fail, (e: CaughtError) => e.code)
    expect(await code({ op: "thread.send", thread, text: "   " })).toBe("invalid")
    expect(await code({ op: "thread.send", thread, text: "x".repeat(20_001) })).toBe("invalid")
    expect(await code({ op: "thread.send", thread: "lark:x:y:z", text: "hi" })).toBe("not_found")
    t.connectors[0]!.threadList[0]!.muted = true
    expect(await code({ op: "thread.send", thread, text: "hi" })).toBe("conflict")
    t.connectors[0]!.threadList[0]!.muted = false

    // A session that waits for a free slot gets an early "queued" answer instead of a timeout.
    let release!: () => void
    t.connectors[0]!.sendGate = new Promise((r) => {
      release = r
    })
    expect(await t.call<object>({ op: "thread.send", thread, text: "later" })).toEqual({
      ok: true,
      queued: true,
    })
    release()
  } finally {
    await t.close()
  }
})

test("threads: list, stop/release/reset reach the connector, tail is bounded, unknown thread is not_found", async () => {
  const t = await running()
  try {
    const { threads } = await t.call<{ threads: HubThreadInfo[] }>({ op: "threads.list" })
    expect(threads).toHaveLength(1)
    const thread = threads[0]!.thread
    await t.call({ op: "thread.stop", thread })
    await t.call({ op: "thread.release", thread })
    await t.call({ op: "thread.reset", thread })
    expect(t.connectors[0]!.calls).toEqual([`stop ${thread}`, `release ${thread}`, `reset ${thread}`])
    expect(
      (await t.call({ op: "thread.stop", thread: "lark:x:y:z" }).then(fail, (e: CaughtError) => e)).code,
    ).toBe("not_found")
    const tail = await t.call<{ entries: unknown[] }>({ op: "thread.tail", thread, limit: 2 })
    expect(tail.entries).toHaveLength(2)
    expect(
      (await t.call({ op: "thread.mute", thread, muted: true }).then(fail, (e: CaughtError) => e)).code,
    ).toBe("not_supported")
    expect(
      (
        await t
          .call({ op: "notify", event: { kind: "error", sessionId: "s", title: "t", summary: "s" } })
          .then(fail, (e: CaughtError) => e)
      ).code,
    ).toBe("not_supported")
  } finally {
    await t.close()
  }
})

test("pairing: approve adds to the allowlist (approver only when asked), deny drops, expired requests are hidden", async () => {
  const now = Date.now()
  const t = await running((c) => {
    c.pending = [
      { code: "111111", user: "lark:ou_bob", name: "Bob", at: now },
      { code: "222222", user: "lark:ou_eve", at: now },
      { code: "333333", user: "lark:ou_old", at: now - 2 * 60 * 60_000 },
    ]
  })
  try {
    const { pending } = await t.call<{ pending: PendingPair[] }>({ op: "pair.list" })
    expect(pending.map((p) => p.code)).toEqual(["111111", "222222"])
    expect((await t.call<HubStatus>({ op: "status" })).pendingPairs).toBe(2)
    await t.call({ op: "pair.approve", code: "111111" })
    let config = readConfig(t.h.home)!
    expect(config.allowFrom).toContain("lark:ou_bob")
    expect(config.approvers).not.toContain("lark:ou_bob")
    await t.call({ op: "pair.deny", code: "222222" })
    config = readConfig(t.h.home)!
    expect(config.allowFrom).not.toContain("lark:ou_eve")
    expect(config.pending.map((p) => p.code)).toEqual(["333333"])
    expect(
      (await t.call({ op: "pair.approve", code: "333333" }).then(fail, (e: CaughtError) => e)).code,
    ).toBe("not_found")
  } finally {
    await t.close()
  }
})

test("owner claim: a DM with the code makes the sender owner, approver and home channel; single use", async () => {
  const t = await running()
  try {
    const watchFrom = (await t.call<HubWatchResult>({ op: "watch", sinceSeq: 0, timeoutMs: 0 })).cursor
    const { code, expiresAt } = await t.call<ClaimResult>({ op: "claim.create" })
    expect(code).toMatch(/^\d{6}-\d{2}$/)
    expect(expiresAt).toBeGreaterThan(Date.now() + 59 * 60_000)
    expect(readHubInfo(t.h.home)!.claimHash).toMatch(/^[a-f0-9]{64}$/)
    expect(readFileSync(paths(t.h.home).hub, "utf8")).not.toContain(code)
    t.adapter.inject(dm("000000-01"))
    t.adapter.inject(dm(code))
    expect(t.connectors[0]!.replies).toEqual(["claimed"])
    const config = readConfig(t.h.home)!
    expect(config.owner).toBe("lark:ou_alice")
    expect(config.allowFrom).toContain("lark:ou_alice")
    expect(config.approvers).toContain("lark:ou_alice")
    expect(config.homeChannel).toEndWith(":dm")
    const watched = await t.call<HubWatchResult>({ op: "watch", sinceSeq: watchFrom, timeoutMs: 0 })
    expect(
      "events" in watched && watched.events.some((e) => e.type === "claimed" && e.name === "Alice"),
    ).toBe(true)
    t.adapter.inject(dm(code, "ou_mallory"))
    expect(readConfig(t.h.home)!.owner).toBe("lark:ou_alice")
  } finally {
    await t.close()
  }
})

test("connection.test uses the injected checker; watch long-poll wakes on a log event", async () => {
  const t = await running()
  try {
    expect(await t.call<object>({ op: "connection.test" })).toEqual({
      ok: true,
      bot: { name: "Amira", openId: "ou_bot" },
    })
    const cursor = (await t.call<HubWatchResult>({ op: "watch", sinceSeq: 0, timeoutMs: 0 })).cursor
    const waiting = t.call<HubWatchResult>({ op: "watch", sinceSeq: cursor, timeoutMs: 10_000 })
    await tick(50)
    t.hub.log.warn("test", "wake up")
    const result = await waiting
    expect("events" in result && result.events.map((e) => e.type)).toEqual(["log"])
  } finally {
    await t.close()
  }
})

test("stop over IPC closes connector and backend, writes stopped and removes the lock", async () => {
  const t = await running()
  try {
    expect(await t.call<object>({ op: "stop" })).toEqual({ stopping: true })
    expect(await t.hub.done).toBe(0)
    expect(t.connectors[0]!.closed).toBe(true)
    expect(t.backend.closed).toBe(true)
    expect(t.adapter.signal?.aborted).toBe(true)
    expect(readHubInfo(t.h.home)!.status).toBe("stopped")
    expect(existsSync(paths(t.h.home).lock)).toBe(false)
    expect((await hubCall(t.h.home, { op: "probe" }).then(fail, (e: CaughtError) => e)).code).toBe(
      "not_running",
    )
  } finally {
    t.h.cleanup()
  }
})

test("a claim code survives a hub restart (hash in hub.json); a core gate that owns claims is preferred", async () => {
  const h = sandbox()
  configure(h.home, h.cwd)
  try {
    const first = new Hub(hubOptions(h.home).options)
    await first.start()
    const { code } = await hubCall<ClaimResult>(h.home, { op: "claim.create" })
    await first.stop()
    const t = hubOptions(h.home)
    const second = new Hub(t.options)
    await second.start()
    t.adapter.inject(dm(code))
    expect(readConfig(h.home)!.owner).toBe("lark:ou_alice")
    await second.stop()

    const restored: string[] = []
    const gated = hubOptions(h.home, {
      createConnector: (deps) =>
        Object.assign(new StubConnector(deps), {
          createClaim: () => ({ code: "482193-07", expiresAt: Date.now() + 1000, hash: "f".repeat(64) }),
          restoreClaim: (hash: string) => restored.push(hash),
        }),
    })
    const third = new Hub(gated.options)
    await third.start()
    expect(await hubCall<ClaimResult>(h.home, { op: "claim.create" })).toMatchObject({ code: "482193-07" })
    expect(readHubInfo(h.home)!.claimHash).toBe("f".repeat(64))
    await third.stop()
    const fourth = new Hub(gated.options)
    await fourth.start()
    expect(restored).toEqual(["f".repeat(64)])
    await fourth.stop()
  } finally {
    h.cleanup()
  }
})

test("config.patch refuses a working directory that does not exist", async () => {
  const t = await running()
  try {
    const { config } = await t.call<{ config: ConnectorConfig }>({ op: "config.get" })
    const missing = await t
      .call({
        op: "config.patch",
        rev: config.rev,
        patch: { chats: { "lark:a:b": { cwd: `${t.h.cwd}/nope` } } },
      })
      .then(fail, (e: CaughtError) => e)
    expect(missing.code).toBe("invalid")
    expect(missing.message).toContain("not an existing")
  } finally {
    await t.close()
  }
})
