/**
 * Hub IPC transport, adapted from agent-bridge: a named pipe (Windows) or a unix socket, one
 * authenticated JSON request line and one JSON response line per connection. No TCP anywhere.
 */
import { timingSafeEqual } from "node:crypto"
import { existsSync, unlinkSync } from "node:fs"
import { createConnection, createServer, type Socket } from "node:net"
import {
  HUB_IDLE_TIMEOUT_MS,
  HUB_MAX_REQUEST_BYTES,
  HUB_MAX_RESPONSE_BYTES,
  type HubErrorCode,
  type HubRequest,
  type HubResponse,
} from "./protocol.ts"
import { errorMessage, privateMode } from "./store.ts"

export class HubCallError extends Error {
  constructor(
    readonly code: HubErrorCode | "not_running" | "timeout",
    message: string,
  ) {
    super(message)
    this.name = "HubCallError"
  }
}

export type HubHandler = (request: HubRequest, signal: AbortSignal) => Promise<unknown>
export interface HubServer {
  close(): Promise<void>
}

function sameToken(value: unknown, token: string): boolean {
  if (typeof value !== "string") return false
  const a = Buffer.from(value)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

const OPS = new Set([
  "probe",
  "status",
  "config.get",
  "config.patch",
  "threads.list",
  "thread.stop",
  "thread.release",
  "thread.reset",
  "thread.mute",
  "thread.tail",
  "thread.send",
  "pair.list",
  "pair.approve",
  "pair.deny",
  "claim.create",
  "connection.test",
  "watch",
  "notify",
  "stop",
])

export async function listenHub(endpoint: string, token: string, handle: HubHandler): Promise<HubServer> {
  if (process.platform !== "win32" && existsSync(endpoint)) {
    // A socket file left by a dead hub; the lock already proved no live hub owns it.
    try {
      unlinkSync(endpoint)
    } catch {}
  }
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    const controller = new AbortController()
    let buffer = ""
    let bytes = 0
    let received = false
    socket.setEncoding("utf8")
    socket.setTimeout(HUB_IDLE_TIMEOUT_MS, () => socket.destroy())
    socket.on("error", () => {})
    socket.on("close", () => {
      sockets.delete(socket)
      controller.abort()
    })
    const reply = (value: HubResponse) => {
      if (socket.destroyed) return
      let line = JSON.stringify(value).replaceAll(token, "[redacted]")
      if (Buffer.byteLength(line) > HUB_MAX_RESPONSE_BYTES)
        line = JSON.stringify({ ok: false, error: { code: "internal", message: "Response is too large" } })
      socket.end(`${line}\n`)
    }
    const fail = (code: HubErrorCode, message: string) => reply({ ok: false, error: { code, message } })
    socket.on("data", (chunk: string) => {
      if (received) {
        socket.destroy()
        return
      }
      bytes += Buffer.byteLength(chunk)
      if (bytes > HUB_MAX_REQUEST_BYTES) {
        received = true
        fail("invalid", "Request is too large")
        return
      }
      buffer += chunk
      const end = buffer.indexOf("\n")
      if (end < 0) return
      received = true
      let envelope: { token?: unknown; request?: { op?: unknown } }
      try {
        envelope = JSON.parse(buffer.slice(0, end))
      } catch {
        fail("invalid", "Invalid request JSON")
        return
      }
      if (!envelope || typeof envelope !== "object" || !sameToken(envelope.token, token)) {
        fail("unauthorized", "Authentication failed")
        return
      }
      const request = envelope.request
      if (
        buffer.slice(end + 1).trim() ||
        !request ||
        typeof request.op !== "string" ||
        !OPS.has(request.op)
      ) {
        fail("invalid", "Send one known operation per connection")
        return
      }
      socket.setTimeout(0)
      void handle(request as HubRequest, controller.signal).then(
        (result) => reply({ ok: true, result: result ?? {} }),
        (error: unknown) => {
          const code = (error as { code?: unknown }).code
          const known: HubErrorCode[] = ["invalid", "conflict", "not_found", "not_supported", "unauthorized"]
          fail(
            known.includes(code as HubErrorCode) ? (code as HubErrorCode) : "internal",
            errorMessage(error),
          )
        },
      )
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(endpoint, () => {
      server.off("error", reject)
      resolve()
    })
  })
  server.on("error", () => {})
  if (process.platform !== "win32") privateMode(endpoint, 0o600)
  let closing: Promise<void> | undefined
  return {
    close() {
      closing ??= new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          for (const socket of sockets) socket.destroy()
        }, 1500)
        server.close(() => {
          clearTimeout(timer)
          if (process.platform !== "win32" && existsSync(endpoint)) {
            try {
              unlinkSync(endpoint)
            } catch {}
          }
          resolve()
        })
        // Long-polling watchers would hold close() open; end them now.
        for (const socket of sockets) socket.end()
      })
      return closing
    },
  }
}

export function callHubRaw<T = unknown>(
  endpoint: string,
  token: string,
  request: HubRequest,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    let buffer = ""
    let bytes = 0
    let finished = false
    const socket = createConnection(endpoint)
    const timer = setTimeout(
      () => finish(new HubCallError("timeout", "Hub call timed out")),
      options.timeoutMs ?? 15_000,
    )
    const abort = () => finish(new HubCallError("timeout", "Hub call cancelled"))
    function finish(error?: Error, result?: T) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", abort)
      socket.destroy()
      if (error) reject(error)
      else resolve(result as T)
    }
    options.signal?.addEventListener("abort", abort, { once: true })
    if (options.signal?.aborted) abort()
    socket.setEncoding("utf8")
    socket.on("connect", () => {
      const line = `${JSON.stringify({ token, request })}\n`
      if (Buffer.byteLength(line) > HUB_MAX_REQUEST_BYTES) {
        finish(new HubCallError("invalid", "Request is too large"))
        return
      }
      socket.write(line)
    })
    socket.on("error", (error) =>
      finish(new HubCallError("not_running", `Hub is not reachable: ${error.message.replaceAll(token, "")}`)),
    )
    socket.on("close", () => finish(new HubCallError("not_running", "Hub closed the connection")))
    socket.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > HUB_MAX_RESPONSE_BYTES) {
        finish(new HubCallError("internal", "Hub response is too large"))
        return
      }
      buffer += chunk
      const end = buffer.indexOf("\n")
      if (end < 0) return
      try {
        const response = JSON.parse(buffer.slice(0, end)) as HubResponse<T>
        if (response.ok) finish(undefined, response.result)
        else finish(new HubCallError(response.error.code, response.error.message))
      } catch {
        finish(new HubCallError("internal", "Invalid hub response"))
      }
    })
  })
}
