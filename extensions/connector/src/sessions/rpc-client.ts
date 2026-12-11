// Adapted from agent-bridge/src/rpc.ts: errors are SessionErrors with the rpc error code.
import type { OpenPipeOptions, PipeProcess } from "@amira/api"
import { errorMessage } from "../core/log.ts"
import { SessionError } from "./backend.ts"
import { ownedPipe } from "./owned-pipe.ts"

export type JsonObject = Record<string, unknown>
export type PipeFactory = (argv: string[], options: OpenPipeOptions) => PipeProcess
export interface RpcExit {
  code: number | null
  error?: string
}

export function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}
}

/** JSONL RPC to one `amira --rpc` child, not JSON-RPC 2.0. */
export class RpcClient {
  stderrTail = ""
  alive = false
  pid?: number
  onEvent: (event: JsonObject) => void = () => {}
  onExit: (exit: RpcExit) => void = () => {}
  readonly exited: Promise<RpcExit>
  private resolveExit!: (exit: RpcExit) => void
  private pipe?: PipeProcess
  private buffer = ""
  private nextId = 0
  private ended = false
  private readonly pending = new Map<
    number,
    {
      resolve: (value: JsonObject) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  constructor(private readonly factory: PipeFactory = ownedPipe) {
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve
    })
  }

  start(argv: string[], options: Omit<OpenPipeOptions, "onEvent">): void {
    if (this.pipe || this.ended) throw new SessionError("invalid", "RPC child already started")
    this.alive = true
    try {
      this.pipe = this.factory(argv, {
        ...options,
        onEvent: (event) => {
          if (event.type === "spawned") this.pid = event.pid
          else if (event.type === "stderr") this.stderrTail = (this.stderrTail + event.data).slice(-16_384)
          else if (event.type === "exit") this.finish(event)
          else if (event.type === "stdout") this.consume(event.data)
        },
      })
      if (this.ended) this.pipe.close(0)
    } catch (error) {
      this.finish({ code: null, error: errorMessage(error) })
    }
  }

  private consume(chunk: string): void {
    this.buffer += chunk
    if (this.buffer.length > 128 * 1024 * 1024) {
      this.protocolError("RPC line exceeded 128 MiB")
      return
    }
    let end = this.buffer.indexOf("\n")
    while (end >= 0) {
      const line = this.buffer.slice(0, end).trim()
      this.buffer = this.buffer.slice(end + 1)
      if (line) {
        let value: JsonObject
        try {
          value = object(JSON.parse(line))
        } catch (error) {
          this.protocolError(`Invalid RPC output: ${errorMessage(error)}`)
          return
        }
        if (typeof value.id === "number" && typeof value.ok === "boolean") {
          const pending = this.pending.get(value.id)
          if (pending) {
            this.pending.delete(value.id)
            clearTimeout(pending.timer)
            if (value.ok) {
              const { id: _id, ok: _ok, ...result } = value
              pending.resolve(result)
            } else {
              const error = object(value.error)
              const code = typeof error.code === "string" ? error.code : "rpc_error"
              pending.reject(new SessionError(code, String(error.message ?? "RPC command failed")))
            }
          }
        } else if (typeof value.type === "string") {
          try {
            this.onEvent(value)
          } catch {} // A listener bug must not break the protocol stream.
        } else {
          this.protocolError("Invalid RPC output: expected a response or an event")
          return
        }
      }
      end = this.buffer.indexOf("\n")
    }
  }

  private protocolError(message: string): void {
    this.close(0)
    this.finish({ code: null, error: message })
  }

  private finish(exit: RpcExit): void {
    if (this.ended) return
    this.ended = true
    this.alive = false
    const error = new SessionError(
      "child_exit",
      `RPC child exited (${exit.code ?? "unknown"})${exit.error ? `: ${exit.error}` : ""}`,
    )
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.resolveExit(exit)
    this.onExit(exit)
  }

  call(cmd: string, params: JsonObject = {}, timeoutMs = 30_000): Promise<JsonObject> {
    if (!this.alive || !this.pipe)
      return Promise.reject(new SessionError("not_running", "RPC child is not running"))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new SessionError("timeout", `RPC ${cmd} timed out`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.pipe?.write(`${JSON.stringify({ ...params, id, cmd })}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  close(graceMs: number): void {
    this.pipe?.close(graceMs)
  }
}
