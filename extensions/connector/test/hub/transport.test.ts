import { expect, test } from "bun:test"
import { createConnection } from "node:net"
import { EventRing } from "../../src/hub/events.ts"
import { HUB_MAX_REQUEST_BYTES } from "../../src/hub/protocol.ts"
import { endpointFor, ensureDir, HubError, newToken } from "../../src/hub/store.ts"
import { callHubRaw, HubCallError, type HubHandler, listenHub } from "../../src/hub/transport.ts"
import { type CaughtError, fail, sandbox } from "./helpers.ts"

function rawSend(endpoint: string, payload: string): Promise<string> {
  return new Promise((resolve) => {
    let out = ""
    const socket = createConnection(endpoint)
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(payload))
    socket.on("data", (c: string) => {
      out += c
    })
    socket.on("close", () => resolve(out))
    socket.on("error", () => resolve(out))
  })
}

async function withServer(
  fn: (endpoint: string, token: string) => Promise<void>,
  handler: HubHandler = async () => ({ pong: true }),
) {
  const h = sandbox()
  ensureDir(h.home)
  const endpoint = endpointFor(h.home)
  const token = newToken()
  const server = await listenHub(endpoint, token, handler)
  try {
    await fn(endpoint, token)
  } finally {
    await server.close()
    h.cleanup()
  }
}

test("an authenticated call gets the handler's result", () =>
  withServer(async (endpoint, token) => {
    expect(await callHubRaw<object>(endpoint, token, { op: "probe" })).toEqual({ pong: true })
  }))

test("a wrong token is unauthorized", () =>
  withServer(async (endpoint) => {
    const error = await callHubRaw(endpoint, newToken(), { op: "probe" }).then(fail, (e: CaughtError) => e)
    expect(error).toBeInstanceOf(HubCallError)
    expect(error.code).toBe("unauthorized")
  }))

test("a request over 1 MiB is refused as invalid", () =>
  withServer(async (endpoint, token) => {
    const big = `${JSON.stringify({ token, request: { op: "probe", pad: "x".repeat(HUB_MAX_REQUEST_BYTES) } })}\n`
    const out = await rawSend(endpoint, big)
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: { code: "invalid" } })
    const local = await callHubRaw(endpoint, token, {
      op: "probe",
      pad: "x".repeat(HUB_MAX_REQUEST_BYTES),
    } as never).then(fail, (e: CaughtError) => e)
    expect(local.code).toBe("invalid")
  }))

test("unknown ops, bad JSON and a second request on one connection are refused", () =>
  withServer(async (endpoint, token) => {
    expect(JSON.parse(await rawSend(endpoint, "{nope\n"))).toMatchObject({ error: { code: "invalid" } })
    expect(
      JSON.parse(await rawSend(endpoint, `${JSON.stringify({ token, request: { op: "rm -rf" } })}\n`)),
    ).toMatchObject({
      error: { code: "invalid" },
    })
    const two = `${JSON.stringify({ token, request: { op: "probe" } })}\n${JSON.stringify({ token, request: { op: "stop" } })}\n`
    expect(JSON.parse(await rawSend(endpoint, two))).toMatchObject({ error: { code: "invalid" } })
  }))

test("handler errors carry their protocol code; anything else is internal", () =>
  withServer(
    async (endpoint, token) => {
      const conflict = await callHubRaw(endpoint, token, { op: "config.patch", rev: 1, patch: {} }).then(
        fail,
        (e: CaughtError) => e,
      )
      expect(conflict.code).toBe("conflict")
      const internal = await callHubRaw(endpoint, token, { op: "status" }).then(fail, (e: CaughtError) => e)
      expect(internal.code).toBe("internal")
      expect(internal.message).toBe("boom")
    },
    async (request: { op: string }) => {
      if (request.op === "config.patch") throw new HubError("moved on", 1, "conflict")
      throw new Error("boom")
    },
  ))

test("responses redact the token even when a handler leaks it", async () => {
  const h = sandbox()
  ensureDir(h.home)
  const endpoint = endpointFor(h.home)
  const token = newToken()
  const server = await listenHub(endpoint, token, async () => ({ leaked: `token=${token}` }))
  try {
    const result = await callHubRaw<{ leaked: string }>(endpoint, token, { op: "probe" })
    expect(result.leaked).not.toContain(token)
  } finally {
    await server.close()
    h.cleanup()
  }
})

test("a silent connection is dropped after the idle timeout", () =>
  withServer(async (endpoint) => {
    const started = Date.now()
    const out = await rawSend(endpoint, "")
    expect(out).toBe("")
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500)
  }))

test("calling a hub that is not there is not_running", async () => {
  const h = sandbox()
  try {
    const error = await callHubRaw(
      endpointFor(h.home),
      newToken(),
      { op: "probe" },
      { timeoutMs: 3000 },
    ).then(fail, (e: CaughtError) => e)
    expect(error.code).toBe("not_running")
  } finally {
    h.cleanup()
  }
})

test("watch: timeout returns no events, an event wakes the waiter, an old cursor resets", async () => {
  const ring = new EventRing(3)
  const empty = await ring.wait(0, 50)
  expect(empty).toEqual({ events: [], cursor: 0 })
  const waiting = ring.wait(0, 5000)
  ring.push({ type: "log", level: "info", text: "hello" })
  const woke = await waiting
  expect("events" in woke && woke.events.map((e) => e.seq)).toEqual([1])
  for (let i = 0; i < 5; i++) ring.push({ type: "log", level: "info", text: `n${i}` })
  expect(ring.since(1)).toEqual({ reset: true, cursor: 6 })
  expect(ring.since(3)).toMatchObject({ events: [{ seq: 4 }, { seq: 5 }, { seq: 6 }] })
  expect(ring.since(6)).toEqual({ events: [], cursor: 6 })
  // A cursor from a previous hub (greater than ours) resets too.
  expect(ring.since(99)).toEqual({ reset: true, cursor: 6 })
  const aborted = new AbortController()
  const pending = ring.wait(6, 10_000, aborted.signal)
  aborted.abort()
  expect(await pending).toEqual({ events: [], cursor: 6 })
})
