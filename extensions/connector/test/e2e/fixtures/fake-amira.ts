/**
 * A fake `amira --rpc` child: reads JSONL commands on stdin and writes responses and events on
 * stdout, like Amira's rpc mode. Prompt text drives it:
 *   [[approve]] asks a tool approval and reports the answer; [[slow]] runs until aborted;
 *   [[tool]] runs one tool; [[crash]] exits mid-turn; anything else is echoed back.
 * FAKE_AMIRA_LOG=<file> appends what it was started with and every command, for assertions.
 */
import { appendFileSync } from "node:fs"

const argv = process.argv.slice(2)
const flag = (name: string) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const logFile = process.env.FAKE_AMIRA_LOG
const log = (entry: Record<string, unknown>) => {
  if (logFile) appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
}

log({
  kind: "start",
  argv,
  cwd: process.cwd(),
  child: process.env.AMIRA_CONNECTOR_CHILD,
  thread: process.env.AMIRA_CONNECTOR_THREAD,
})

if (!argv.includes("--rpc")) {
  process.stderr.write("fake-amira: --rpc required\n")
  process.exit(2)
}
const resume = flag("--resume")
if (resume?.startsWith("missing")) {
  process.stderr.write(`no session ${resume}\n`)
  process.exit(1)
}

const sessionId = resume ?? `s_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
let seq = 0
let busy = false
let turn = 0
let turnId = ""
let lastTurn: Record<string, unknown> = { messages: [] }
const pendingUi = new Map<string, { data: Record<string, unknown>; resolve: (v: unknown) => void }>()
let abortTurn: (() => void) | undefined

const write = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}
const emit = (type: string, data: Record<string, unknown> = {}) =>
  write({ seq: ++seq, ts: Date.now(), sessionId, ...(turnId ? { turnId } : {}), type, data })

emit("session.start", {
  reason: resume ? "resume" : "startup",
  cwd: flag("-C") ?? process.cwd(),
  model: { provider: "fake", model: flag("-m") ?? "default" },
})

async function runTurn(text: string): Promise<void> {
  busy = true
  turnId = `t_${++turn}`
  emit("turn.start", { prompt: { role: "user", content: text } })
  let reply = ""
  let reason = "done"
  const say = (t: string) => {
    reply += t
    emit("message.delta", { kind: "text", text: t })
  }
  try {
    if (text.includes("[[crash]]")) {
      say("about to crash")
      await Bun.sleep(20)
      process.exit(3)
    }
    if (text.includes("[[tool]]")) {
      emit("tool.execute.start", { toolCallId: "c1", name: "bash", args: { command: "ls" } })
      emit("tool.execute.end", {
        toolCallId: "c1",
        name: "bash",
        result: { content: [{ type: "text", text: "a.txt" }] },
        durationMs: 1,
      })
    }
    if (text.includes("[[approve]]")) {
      const requestId = `req_${turn}`
      const answer = await new Promise<unknown>((resolve) => {
        const data = {
          requestId,
          kind: "confirm",
          title: "Allow bash?",
          message: "Runs a command.\nrm -rf build",
          always: true,
          other: true,
          source: "approval",
          preview: [{ kind: "code", text: "rm -rf build" }],
        }
        pendingUi.set(requestId, { data, resolve })
        emit("ui.request", data)
        abortTurn = () => resolve(null)
      })
      say(`approved=${JSON.stringify(answer)}`)
    } else if (text.includes("[[slow]]")) {
      say("working")
      await new Promise<void>((resolve) => {
        abortTurn = resolve
      })
      reason = "aborted"
    } else {
      const shown = text.length > 60 ? `${text.slice(0, 60)}…` : text
      say("Echo: ")
      await Bun.sleep(5)
      say(shown)
    }
  } finally {
    abortTurn = undefined
    for (const [id, p] of pendingUi) {
      pendingUi.delete(id)
      emit("ui.resolved", { requestId: id, cancelled: true })
      p.resolve(null)
    }
    busy = false
    lastTurn = { turnId, reason, text: reply, messages: [] }
    emit("turn.end", { reason, steps: 1 })
    turnId = ""
  }
}

function handle(req: Record<string, unknown>) {
  const id = req.id
  const ok = (result: Record<string, unknown> = {}) => write({ id, ok: true, ...result })
  const fail = (code: string, message: string) => write({ id, ok: false, error: { code, message } })
  log({
    kind: "cmd",
    cmd: req.cmd,
    ...(req.cmd === "ui.respond" ? { requestId: req.requestId, value: req.value } : {}),
    ...(req.display ? { display: req.display } : {}),
  })
  switch (req.cmd) {
    case "state":
      return ok({
        sessionId,
        busy,
        model: "fake/default",
        uiRequests: [...pendingUi.values()].map((p) => p.data),
      })
    case "prompt": {
      if (busy) return fail("busy", "a turn is running; steer it or wait for turn.end")
      ok({ turnId: `t_${turn + 1}` })
      void runTurn(String(req.text ?? ""))
      return
    }
    case "steer":
      ok({ queued: busy })
      emit("turn.steer", {
        state: busy ? "queued" : "injected",
        message: { role: "user", content: req.text },
      })
      return
    case "abort":
      ok({ aborted: busy })
      abortTurn?.()
      return
    case "ui.respond": {
      const pending = pendingUi.get(String(req.requestId))
      if (!pending) return fail("not_found", `no pending request "${String(req.requestId)}"`)
      pendingUi.delete(String(req.requestId))
      ok()
      emit("ui.resolved", {
        requestId: req.requestId,
        cancelled: req.value === null,
        ...(typeof req.value === "boolean" || typeof req.value === "string" ? { value: req.value } : {}),
      })
      pending.resolve(req.value)
      return
    }
    case "session.read":
      return ok(req.what === "lastTurn" ? lastTurn : { messages: [] })
    default:
      return fail("unknown_command", `Unknown command ${String(req.cmd)}`)
  }
}

let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk: string) => {
  buffer += chunk
  let end = buffer.indexOf("\n")
  while (end >= 0) {
    const line = buffer.slice(0, end).trim()
    buffer = buffer.slice(end + 1)
    if (line) handle(JSON.parse(line))
    end = buffer.indexOf("\n")
  }
})
process.stdin.on("end", () => {
  log({ kind: "exit" })
  process.exit(0)
})
