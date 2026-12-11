/**
 * A local stand-in for the Feishu open platform: REST endpoints the adapter uses, and the long
 * connection (endpoint discovery + WebSocket with pbbp2 protobuf frames, as node-sdk 1.77.0 speaks it;
 * frame layout from the spike's 00-offline-sdk.ts). Point the adapter's `domain` at `url`.
 */
import protobuf from "protobufjs"

export interface FakeRequest {
  method: string
  path: string
  query: Record<string, string>
  body: Record<string, unknown> | undefined
  auth: string | null
  at: number
}

export interface FakeReply {
  status?: number
  body: unknown
  headers?: Record<string, string>
}

export interface Ack {
  id: string
  code: number
  data?: unknown
  at: number
}

const root = protobuf.Root.fromJSON({
  nested: {
    pbbp2: {
      nested: {
        Header: { fields: { key: { type: "string", id: 1 }, value: { type: "string", id: 2 } } },
        Frame: {
          fields: {
            SeqID: { type: "uint64", id: 1 },
            LogID: { type: "uint64", id: 2 },
            service: { type: "int32", id: 3 },
            method: { type: "int32", id: 4 },
            headers: { rule: "repeated", type: "Header", id: 5 },
            payloadEncoding: { type: "string", id: 6 },
            payloadType: { type: "string", id: 7 },
            payload: { type: "bytes", id: 8 },
            LogIDNew: { type: "string", id: 9 },
          },
        },
      },
    },
  },
})
const Frame = root.lookupType("pbbp2.Frame")

function eventFrame(frameId: string, body: unknown, type = "event"): Uint8Array {
  return Frame.encode(
    Frame.create({
      SeqID: 1,
      LogID: 1,
      service: 7,
      method: 1, // data frame
      headers: [
        { key: "type", value: type },
        { key: "message_id", value: frameId },
        { key: "sum", value: "1" },
        { key: "seq", value: "0" },
        { key: "trace_id", value: `t-${frameId}` },
      ],
      payload: new TextEncoder().encode(JSON.stringify(body)),
    }),
  ).finish()
}

export interface FakeLarkOptions {
  appId?: string
  appSecret?: string
  botOpenId?: string
  botName?: string
  /** Delay before the WS endpoint answers (ms). */
  endpointDelayMs?: number
}

export const FAKE_APP_ID = "cli_0123456789abcdef"
export const FAKE_SECRET = "fake_secret"
export const BOT_OPEN_ID = "ou_bot"

export function createFakeLark(opts: FakeLarkOptions = {}) {
  const appId = opts.appId ?? FAKE_APP_ID
  const appSecret = opts.appSecret ?? FAKE_SECRET
  const requests: FakeRequest[] = []
  const acks: Ack[] = []
  const queued: { match: (r: FakeRequest) => boolean; reply: FakeReply }[] = []
  const sockets = new Set<{ send(d: Uint8Array): void; close(): void }>()
  let seq = 0
  let tokenSeq = 0
  let endpointCalls = 0

  const ok = (data: unknown = {}): FakeReply => ({ body: { code: 0, msg: "success", data } })

  function defaultReply(r: FakeRequest): FakeReply {
    const p = r.path
    if (p === "/open-apis/auth/v3/tenant_access_token/internal") {
      if (r.body?.app_id === appId && r.body?.app_secret === appSecret) {
        tokenSeq++
        return { body: { code: 0, msg: "ok", tenant_access_token: `t-${tokenSeq}`, expire: 7200 } }
      }
      return { status: 400, body: { code: 10014, msg: "app secret invalid" } }
    }
    if (!r.auth?.startsWith("Bearer t-"))
      return { status: 401, body: { code: 99991663, msg: "Invalid access token" } }
    if (p === "/open-apis/bot/v3/info") {
      return {
        body: {
          code: 0,
          msg: "ok",
          bot: {
            open_id: opts.botOpenId ?? BOT_OPEN_ID,
            app_name: opts.botName ?? "Amira",
            activate_status: 2,
          },
        },
      }
    }
    const reply = p.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/)
    const single = p.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)$/)
    if (r.method === "POST" && p === "/open-apis/im/v1/messages") {
      return ok({ message_id: `om_gen_${++seq}`, chat_id: r.body?.receive_id })
    }
    if (r.method === "POST" && reply) {
      return ok({
        message_id: `om_gen_${++seq}`,
        root_id: reply[1],
        parent_id: reply[1],
        thread_id: r.body?.reply_in_thread ? "omt_1" : undefined,
      })
    }
    if ((r.method === "PATCH" || r.method === "PUT") && /^\/open-apis\/im\/v1\/messages\/[^/]+$/.test(p))
      return ok()
    if (r.method === "GET" && single) {
      return ok({
        items: [
          {
            message_id: single[1],
            root_id: "om_root_from_get",
            chat_id: "oc_from_get",
            msg_type: "interactive",
          },
        ],
      })
    }
    if (r.method === "POST" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/reactions$/.test(p)) {
      return ok({ reaction_id: `r_${++seq}` })
    }
    if (r.method === "DELETE" && /\/reactions\/[^/]+$/.test(p)) return ok()
    if (r.method === "POST" && p === "/open-apis/cardkit/v1/cards") return ok({ card_id: `card_${++seq}` })
    if (p.startsWith("/open-apis/cardkit/v1/cards/")) return ok()
    return { status: 404, body: { code: 404, msg: `fake: no route ${r.method} ${p}` } }
  }

  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === "/callback/ws/endpoint") {
        endpointCalls++
        const body = (await req.json()) as { AppID?: string; AppSecret?: string }
        if (opts.endpointDelayMs) await Bun.sleep(opts.endpointDelayMs)
        if (body.AppID !== appId || body.AppSecret !== appSecret) {
          return Response.json({ code: 1000040343, msg: "app secret invalid" })
        }
        return Response.json({
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${srv.port}/ws?fpid=1&device_id=dev1&service_id=7`,
            ClientConfig: { PingInterval: 120, ReconnectCount: 0, ReconnectInterval: 1, ReconnectNonce: 0 },
          },
        })
      }
      if (url.pathname === "/ws" && srv.upgrade(req)) return undefined
      const text = req.method === "GET" || req.method === "DELETE" ? "" : await req.text()
      const r: FakeRequest = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
        auth: req.headers.get("authorization"),
        at: Date.now(),
      }
      requests.push(r)
      const qi = queued.findIndex((q) => q.match(r))
      const reply = qi >= 0 ? queued.splice(qi, 1)[0]!.reply : defaultReply(r)
      return Response.json(reply.body, { status: reply.status ?? 200, headers: reply.headers })
    },
    websocket: {
      open(ws) {
        sockets.add(ws)
      },
      close(ws) {
        sockets.delete(ws)
      },
      message(_ws, data) {
        const f = Frame.decode(data as Uint8Array) as unknown as {
          method: number
          headers: { key: string; value: string }[]
          payload: Uint8Array
        }
        if (f.method !== 1) return // ping / control
        const id = f.headers.find((h) => h.key === "message_id")?.value ?? "?"
        const resp = JSON.parse(new TextDecoder().decode(f.payload)) as { code: number; data?: string }
        acks.push({
          id,
          code: resp.code,
          data: resp.data ? JSON.parse(Buffer.from(resp.data, "base64").toString()) : undefined,
          at: Date.now(),
        })
      },
    },
  })

  const url = `http://127.0.0.1:${server.port}`

  return {
    url,
    appId,
    appSecret,
    requests,
    acks,
    get endpointCalls() {
      return endpointCalls
    },
    get connected() {
      return sockets.size
    },
    /** Answer the next request matching `METHOD /path` (prefix match on the path) with `reply`. */
    queue(match: string | ((r: FakeRequest) => boolean), reply: FakeReply) {
      const fn =
        typeof match === "string"
          ? (r: FakeRequest) => {
              const [method, path] = match.split(" ") as [string, string]
              return r.method === method && r.path.startsWith(path)
            }
          : match
      queued.push({ match: fn, reply })
    },
    /** Push an event (schema 2.0 body) over every open socket. */
    push(frameId: string, body: unknown, type = "event") {
      const frame = eventFrame(frameId, body, type)
      for (const s of sockets) s.send(frame)
    },
    async waitAck(id: string, timeoutMs = 4000): Promise<Ack> {
      const until = Date.now() + timeoutMs
      for (;;) {
        const a = acks.find((x) => x.id === id)
        if (a) return a
        if (Date.now() > until) throw new Error(`no ack for ${id}`)
        await Bun.sleep(10)
      }
    },
    async waitFor<T>(fn: () => T | undefined, timeoutMs = 4000): Promise<T> {
      const until = Date.now() + timeoutMs
      for (;;) {
        const v = fn()
        if (v !== undefined && v !== false) return v
        if (Date.now() > until) throw new Error("waitFor timed out")
        await Bun.sleep(10)
      }
    },
    dropSockets() {
      for (const s of sockets) s.close()
    },
    find(method: string, pathPrefix: string): FakeRequest[] {
      return requests.filter((r) => r.method === method && r.path.startsWith(pathPrefix))
    },
    stop() {
      server.stop(true)
    },
  }
}

export type FakeLark = ReturnType<typeof createFakeLark>
