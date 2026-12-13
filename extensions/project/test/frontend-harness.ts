// offline.ts must run first (bunfig.toml preload): these real host imports must never resolve a live home.

import { expect } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Extension, SessionControl, TerminalApi } from "@amira/api"
import { frontendSuite, requireFrontendHost, waitFor } from "./frontend-host.ts"
import { fixtureShell } from "./implement-fixture.ts"

export { frontendSuite, waitFor }
export const ESC = "\x1b[27u"
export const F6 = "\x1b[17~"

/** The upstream fullscreen app runtime (D128), with host-owned conversations and durable sessions. */
export async function frontend(
  existing?: { root: string; file: string },
  extraTools: import("@amira/api").ToolDefinition[] = [],
  options: {
    extensions?: { name: string; extension: Extension }[]
    rows?: number
    commandTimeoutMs?: number
  } = {},
) {
  const {
    ai: { createAi, createMockDialect },
    core: { Agent, EventBus, InterceptorRegistry, SessionStore, ToolRegistry },
    host: { AgentTree, CommandHost, ExtensionHost },
    app: { runInteractive },
    files: { fileList },
    builtin: { writeTool, applyPatchTool },
    harness: { noProbe, paste },
    kit: { FakeTerminal },
    screen: { VirtualScreen },
    extension: { createProjectExtension },
    store: { IterationStore, readProject },
  } = requireFrontendHost()
  const root = existing?.root ?? (await mkdtemp(path.join(tmpdir(), "project-frontend-")))
  const cwd = path.join(root, "work")
  await mkdir(cwd, { recursive: true })
  const bus = new EventBus()
  const tools = new ToolRegistry()
  tools.register(writeTool, "builtin-tools")
  tools.register(applyPatchTool, "builtin-tools")
  if (!extraTools.some((tool) => tool.name === "bash")) tools.register(fixtureShell, "offline-fixture")
  for (const tool of extraTools) tools.register(tool, "offline-fixture")
  const interceptors = new InterceptorRegistry()
  const mock = createMockDialect([])
  const ai = createAi({
    dialects: [mock],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "https://offline.invalid" }],
    retry: { retries: 0 },
  })
  const tree = new AgentTree({ ai, sections: () => [] })
  const session = existing
    ? SessionStore.open(existing.file)
    : SessionStore.create({ cwd, dir: path.join(root, "sessions") })
  const agent = new Agent({
    ai,
    model: ai.model("mock/frontend"),
    cwd,
    session,
    tree,
    bus,
    tools,
    interceptors,
    systemPrompt: "",
    providerSettings: { mock: { tools: { edit: "both" } } },
    approve: async (request, signal) => ({
      approved:
        (await host.ui.api().confirm("Approve file tool", JSON.stringify(request), {
          signal,
          sessionId: request.sessionId,
        })) === true,
    }),
  })
  // A small session-control bridge, as in app-harness.ts. No UI API or conversation is substituted.
  const control = {
    info: () => ({
      id: agent.sessionId,
      cwd,
      file: session.file,
      model: { provider: "mock", model: "frontend" },
      contextWindow: 128_000,
      shell: "both",
      busy: agent.busy,
    }),
    data: agent.data,
    messages: () => agent.messages,
    models: () => ["mock/frontend", "mock/reviewer"],
    replies: () => [],
    subagents: () => [],
  } as unknown as SessionControl
  const host = new ExtensionHost({
    bus,
    ai,
    tools,
    interceptors,
    cwd,
    conversations: { ai, tools, tree, home: path.join(root, "owned-home"), agent: () => agent },
    settingsSources: { cwd, home: process.env.AMIRA_HOME! },
  })
  host.setSessionControl(control, () => agent)
  for (const fixture of options.extensions ?? []) {
    expect(await host.load(fixture.extension, `test:${fixture.name}`, fixture.name)).toBe(true)
  }
  expect(
    await host.load(createProjectExtension(), "test:project-frontend", `frontend-${path.basename(root)}`),
  ).toBe(true)
  const commands = new CommandHost({ registry: host.commands, bus, ui: host.ui, control, agent })
  const runCommand = commands.run.bind(commands)
  let commandRunning = false
  // Observe the public command boundary without substituting its execution or UI.
  commands.run = async (...args) => {
    commandRunning = true
    try {
      return await runCommand(...args)
    } finally {
      commandRunning = false
    }
  }
  const rows = options.rows ?? 42
  const terminal = new FakeTerminal(120, rows)
  const screen = new VirtualScreen(120, rows)
  const write = terminal.write.bind(terminal)
  let commandScreen: InstanceType<typeof VirtualScreen> | undefined
  terminal.write = (data) => {
    write(data)
    screen.write(data)
    commandScreen?.write(data)
  }
  const outputs: { text: string; level: string }[] = []
  const off = bus.subscribe(
    (event) => {
      if (event.type === "command.output") outputs.push({ text: event.data.text, level: event.data.level })
    },
    { types: ["command.output"] },
  )
  const exited = runInteractive({
    agent,
    terminal,
    commands,
    ui: host.ui,
    status: host.status,
    panels: host.panels,
    views: host.views,
    toolRenderers: host.renderers,
    bindTerminal: (t: TerminalApi) => host.bindTerminal(t),
    setup: noProbe,
    files: fileList(async () => []),
    env: {},
    settings: { margin: 0, marginRows: 0, panelLayout: "dock" },
    onReady: () => agent.start("startup"),
  })
  const live = () => screen.lines.join("\n")
  const all = () => [...screen.scrollback, ...screen.lines].join("\n")
  const visible = async (text: string) => {
    try {
      await waitFor(() => live().includes(text), `fullscreen screen: ${text}`, 20_000)
    } catch (error) {
      throw new Error(`${String(error)}\n${live()}`)
    }
  }
  const dialog = async (title: string, timeoutMs = 60_000) => {
    try {
      await waitFor(
        () => host.ui.pending[0]?.title === title && live().includes(`╭─ ${title}`),
        `fullscreen visible dialog: ${title}`,
        timeoutMs,
      )
    } catch (error) {
      throw new Error(`${String(error)}\nPending: ${host.ui.pending[0]?.title}\n${live()}`)
    }
    expect(host.ui.pending).toHaveLength(1)
  }
  const idle = () =>
    waitFor(
      () => !commandRunning && !live().includes("esc cancel command"),
      "command completed",
      options.commandTimeoutMs ?? 60_000,
    )
  const dismissed = async () => {
    await waitFor(() => host.ui.pending.length === 0, "dialog dismissed", 20_000)
    await idle()
  }
  /**
   * Runs a /project command and waits for its output. `drawn: false` is for a command that
   * focuses another conversation right after printing: the host draws the output in the
   * conversation that ran it, which is no longer on screen, so only its emission is checked.
   */
  const command = async (
    text: string,
    output: string | readonly string[],
    timeoutMs = 20_000,
    options: { drawn?: boolean } = {},
  ) => {
    const expected = typeof output === "string" ? [output] : output
    const before = outputs.length
    // Only terminal writes after this command count as rendering. Old model/tool
    // scrollback (for example bun main.ts) must not satisfy a new command's wait.
    const freshScreen = new VirtualScreen(120, rows)
    commandScreen = freshScreen
    terminal.send(`${paste(`/project ${text}`)}\r`)
    try {
      await waitFor(
        () => {
          const fresh = outputs.slice(before)
          const failed = fresh.find((line) => line.level === "error")
          if (failed) throw new Error(`Command ${text} failed: ${failed.text}\n${live()}`)
          const rendered = [...freshScreen.scrollback, ...freshScreen.lines]
            .map((line) => line.trim())
            .join("")
          return (
            !commandRunning &&
            !live().includes("esc cancel command") &&
            expected.every(
              (part) =>
                fresh.some((line) => line.text.includes(part)) &&
                (options.drawn === false || rendered.includes(part)),
            )
          )
        },
        `command ${text}: ${expected.join("; ")}`,
        timeoutMs,
      )
    } catch (error) {
      throw new Error(`${String(error)}\n${live()}`)
    } finally {
      commandScreen = undefined
    }
  }
  const send = (text: string) => terminal.send(`${paste(`/project ${text}`)}\r`)
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    // Unloading cancels any visible question, releases actual owned handles and their leases.
    terminal.send(ESC)
    await dismissed()
    await bus.flush()
    host.unloadAll()
    await host.drain()
    agent.abort()
    await bus.flush()
    terminal.send("\x15\x04\x04")
    expect(await exited).toBe(0)
    await agent.dispose()
    off()
    session.release()
  }
  const cleanup = async () => {
    await stop()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  try {
    await visible("Amira")
    if (!existing) await command("new Frontend --language en", "Attached project Frontend")
    const project = await readProject(cwd)
    const store = new IterationStore(project)
    return {
      root,
      file: session.file,
      cwd,
      project,
      store,
      host,
      agent,
      mock,
      terminal,
      screen,
      live,
      all,
      visible,
      dialog,
      dismissed,
      idle,
      command,
      send,
      stop,
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export async function confirmSkip(f: Awaited<ReturnType<typeof frontend>>) {
  f.send("skip design")
  await f.dialog("Confirm stage change")
  f.terminal.send("\x1b[B\r")
  await f.dismissed()
  await f.visible("prototype · idle")
  expect((await f.store.read()).stage).toBe("prototype")
}
