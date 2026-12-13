import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ExtensionAPI, ViewLine } from "@amira/api"
import {
  bindWorkflowSource,
  createWorkflowSource,
  type DashboardSource,
  type DashboardSources,
} from "../src/dashboard.ts"
import { callHash, Journal, type RunRecord, writeRun } from "../src/journal.ts"
import { type AgentNode, phaseOf } from "../src/progress.ts"
import { WorkflowRun } from "../src/run.ts"
import { fakeGroup } from "./fakes.ts"

const lineText = (line: ViewLine) =>
  line.kind === "segments" ? line.parts.map((part) => ("text" in part ? part.text : "")).join("") : line.text

const dirs: string[] = []
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tmp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "wf-dashboard-"))
  dirs.push(dir)
  return dir
}

function registry() {
  const sources = new Map<string, DashboardSource>()
  let changes = 0
  let removals = 0
  const service: DashboardSources = {
    register(source) {
      if (sources.has(source.id)) throw new Error("duplicate source")
      sources.set(source.id, source)
      const unsubscribe = source.subscribe?.(() => {
        changes++
      })
      return () => {
        if (sources.get(source.id) !== source) return
        sources.delete(source.id)
        unsubscribe?.()
        removals++
      }
    },
  }
  return {
    service,
    sources,
    get changes() {
      return changes
    },
    get removals() {
      return removals
    },
  }
}

function host() {
  const services = new Map<string, unknown>()
  const api = {
    useService: (name: string) => services.get(name),
    provideService(name: string, value: unknown) {
      services.set(name, value)
      return () => {
        if (services.get(name) === value) services.delete(name)
      }
    },
  } as unknown as ExtensionAPI
  return { api, services }
}

test("optional service handles late installation, dashboard reload, session pause, and owner disposal", () => {
  const { api, services } = host()
  const adapter = createWorkflowSource("/project")
  let disposed = 0
  const binding = bindWorkflowSource(api, adapter.source, () => {
    disposed++
    adapter.dispose()
  })
  cleanup.push(binding.dispose)
  expect(services.has("dashboard.sources")).toBe(false)
  const first = registry()
  services.set("dashboard.sources", first.service)
  binding.refresh()
  binding.refresh()
  expect(first.sources.get("workflow")).toBe(adapter.source)
  adapter.load([])
  expect(first.changes).toBe(1)

  const replacement = registry()
  services.set("dashboard.sources", replacement.service)
  binding.refresh()
  expect(first.sources.size).toBe(0)
  expect(first.removals).toBe(1)
  adapter.load([])
  expect(first.changes).toBe(1)
  expect(replacement.changes).toBe(1)
  binding.pause()
  binding.refresh()
  expect(replacement.sources.size).toBe(0)
  binding.resume()
  expect(replacement.sources.size).toBe(1)

  services.delete("dashboard.sources")
  binding.refresh()
  expect(replacement.sources.size).toBe(0)
  services.set("dashboard.sources", replacement.service)
  binding.refresh()
  // The host removes provided services on unload; no invented extension unload event.
  services.delete("workflow.dashboard-owner")
  binding.refresh()
  binding.dispose()
  expect(disposed).toBe(1)
  expect(replacement.sources.size).toBe(0)
  binding.refresh()
  expect(replacement.sources.size).toBe(0)
})

test("a replacement workflow instance retries registration after the old owner releases it", () => {
  const { api, services } = host()
  const dashboard = registry()
  services.set("dashboard.sources", dashboard.service)
  const old = bindWorkflowSource(api, createWorkflowSource("/old").source)
  cleanup.push(old.dispose)
  services.delete("workflow.dashboard-owner")
  const source = createWorkflowSource("/new").source
  const next = bindWorkflowSource(api, source)
  cleanup.push(next.dispose)
  old.refresh()
  next.refresh()
  expect(dashboard.sources.get("workflow")).toBe(source)
  old.dispose()
  expect(dashboard.sources.get("workflow")).toBe(source)
})

test("finished run loading exposes script phases, call details, and original child session IDs", () => {
  const root = tmp()
  const dir = path.join(root, "wf_saved")
  const record: RunRecord = {
    id: "wf_saved",
    meta: { name: "review", description: "Review changes", phases: ["Read", "Verify"] },
    args: null,
    source: "inline",
    status: "error",
    startedAt: 10,
    endedAt: 40,
    resumes: 1,
  }
  writeRun(dir, record)
  const journal = new Journal(dir)
  journal.record({
    key: "old#0",
    call: 1,
    attempt: 0,
    label: "Old attempt",
    text: "old",
    status: "done",
    durationMs: 5,
  })
  // Completion order is different from call order; phase and call IDs must remain stable.
  journal.record({
    key: "b#0",
    call: 2,
    attempt: 1,
    label: "Check",
    prompt: "Check the findings",
    phase: "Verify",
    status: "error",
    error: "provider down",
    text: "",
    tokens: 12,
    startedAt: 20,
    durationMs: 20,
    model: "p/m",
    sessionId: "child-2",
  })
  journal.record({
    key: "a#0",
    call: 1,
    attempt: 1,
    label: "Read",
    prompt: "Read files",
    phase: "Read",
    status: "cached",
    text: "Found two issues",
    tokens: 0,
    cost: 0,
    startedAt: 10,
    durationMs: 0,
    sessionId: "original-child",
  })
  const adapter = createWorkflowSource("/project")
  adapter.load([root])
  const snapshot = adapter.source.snapshot()
  expect(snapshot.workspace).toBe("/project")
  expect(snapshot.phases.map((phase) => phase.name)).toEqual(["review · Read", "review · Verify"])
  const agents = snapshot.phases.flatMap((phase) => phase.groups.flatMap((group) => group.agents))
  expect(agents.map((agent) => agent.status)).toEqual(["done", "failed"])
  expect(agents[1]).toMatchObject({
    task: "Check the findings",
    files: [],
    actions: [],
    startedAt: 20,
    durationMs: 20,
  })
  expect(agents[1]!.cost).toBeUndefined()
  expect(agents[1]!.progress).toBeUndefined()
  expect(agents.map((agent) => agent.sessionId)).toEqual(["original-child", "child-2"])
  expect(snapshot.note).not.toContain("informational")
  expect(agents[1]).not.toHaveProperty("tokens")
  const details = adapter.source.details(agents[1]!.id)!
  expect(details.summary.map(lineText).join("\n")).toContain("Child session: child-2")
  expect(details.summary.map(lineText).join("\n")).toContain("Tokens: 12 · cost: unknown")
  expect(details.logs.map(lineText)).toContain("provider down")
  expect(adapter.source.details(agents[0]!.id)!.summary.map(lineText)).toContain(
    "Child session: original-child",
  )
  expect(adapter.source.act).toBeUndefined()
  expect(adapter.source.details("missing")).toBeUndefined()
  expect(adapter.source.snapshot()).toEqual(snapshot)
  writeRun(dir, { ...record, startedBy: { sessionId: "s_member", label: "researcher" } })
  adapter.load([root])
  expect(adapter.source.snapshot().phases[0]!.name).toBe("review · researcher · Read")
  expect(adapter.source.details(agents[0]!.id)!.summary.map(lineText)).toContain(
    "Started by: researcher (s_member)",
  )
})

test("dashboard maps whole live agents and restores archived early-end notes", () => {
  const root = tmp()
  const run = new WorkflowRun({
    id: "wf_states",
    dir: path.join(root, "wf_states"),
    source: `export const meta = { name: "states", description: "States", phases: [] }`,
    origin: "inline",
    args: null,
    group: fakeGroup({ name: "states" }, () => ({ text: "unused" })),
    cwd: root,
    home: root,
    roles: () => new Map(),
    git: async () => ({ ok: false, output: "" }),
    loadWorkflow: () => undefined,
    onChange() {},
  })
  const nodes: AgentNode[] = [
    { kind: "agent", call: 1, label: "early", status: "done", note: "" },
    { kind: "agent", call: 2, label: "paused", status: "working", paused: true },
    { kind: "agent", call: 3, label: "idle", status: "working", idle: true },
    { kind: "agent", call: 4, label: "merged", status: "done", worktreeNote: "Changes merged" },
  ]
  phaseOf(run.flow, "").items.push(...nodes)
  const adapter = createWorkflowSource(root)
  adapter.update(run)
  const agents = adapter.source
    .snapshot()
    .phases.flatMap((phase) => phase.groups.flatMap((group) => group.agents))
  expect(agents.map((agent) => agent.status)).toEqual(["stopped", "paused", "idle", "done"])
  expect(adapter.source.details(agents[0]!.id)!.summary.map(lineText)).toContain("Call 1: stopped")
  expect(agents[0]!.progress).toBeUndefined()

  const dir = path.join(root, "wf_states")
  writeRun(dir, { ...run.record, status: "done" })
  const journal = new Journal(dir)
  for (const node of [nodes[0]!, nodes[3]!])
    journal.record({
      key: `call${node.call}#0`,
      call: node.call,
      label: node.label,
      status: "done",
      note: node.note,
      worktreeNote: node.worktreeNote,
      text: "result",
      durationMs: 1,
    })
  const saved = createWorkflowSource(root)
  saved.load([root])
  const archived = saved.source
    .snapshot()
    .phases.flatMap((phase) => phase.groups.flatMap((group) => group.agents))
  expect(archived.map((agent) => agent.status)).toEqual(["stopped", "done"])
  expect(saved.source.details(archived[0]!.id)!.summary.map(lineText)).toContain("Call 1: stopped")
})

test("live dashboard retains worktree recovery in Summary and Logs after run-log eviction", () => {
  const root = tmp()
  const recovery = "worktree NOT merged: recover patch D:/recovery/unmerged.diff"
  const run = new WorkflowRun({
    id: "wf_recovery",
    dir: path.join(root, "wf_recovery"),
    source: `export const meta = { name: "recovery", description: "Recovery", phases: ["Code"] }`,
    origin: "inline",
    args: null,
    group: fakeGroup({ name: "recovery" }, () => ({ text: "unused" })),
    cwd: root,
    home: root,
    roles: () => new Map(),
    git: async () => ({ ok: false, output: "" }),
    loadWorkflow: () => undefined,
    onChange() {},
  })
  run.status = "done"
  phaseOf(run.flow, "Code").items.push({
    kind: "agent",
    call: 1,
    label: "Implement",
    status: "done",
    worktreeNote: recovery,
    text: "Implemented",
  })
  run.logs.push({ level: "warning", text: recovery })
  const adapter = createWorkflowSource(root)
  for (const laterLogs of [0, 51]) {
    for (let index = 0; index < laterLogs; index++)
      run.logs.push({ level: "info", text: `Later log ${index}` })
    adapter.update(run)
    const agent = adapter.source.snapshot().phases[0]!.groups[0]!.agents[0]!
    const details = adapter.source.details(agent.id)!
    expect(agent.status).toBe("done")
    expect(details.summary.map(lineText)).toContain(recovery)
    expect(details.logs.map(lineText)).toContain(recovery)
    expect(details.summary).toContainEqual({ kind: "warning", text: recovery })
  }
})

test("archived dashboard retains worktree recovery independently of early-stop notes", () => {
  const root = tmp()
  const dir = path.join(root, "wf_recovery")
  const recovery = "worktree NOT merged: recover patch D:/recovery/unmerged.diff"
  writeRun(dir, {
    id: "wf_recovery",
    meta: { name: "recovery", description: "Recovery", phases: ["Code"] },
    args: null,
    source: "inline",
    status: "done",
    startedAt: 10,
    endedAt: 20,
  })
  new Journal(dir).record({
    key: "implement#0",
    call: 1,
    phase: "Code",
    label: "Implement",
    status: "done",
    worktreeNote: recovery,
    text: "Implemented",
    durationMs: 10,
  })
  const saved = createWorkflowSource(root)
  saved.load([root])
  const agent = saved.source.snapshot().phases[0]!.groups[0]!.agents[0]!
  const details = saved.source.details(agent.id)!
  expect(agent.status).toBe("done")
  expect(details.summary.map(lineText)).toContain(recovery)
  expect(details.logs.map(lineText)).toContain(recovery)
  expect(details.summary).toContainEqual({ kind: "warning", text: recovery })
})

test("legacy resumed runs retain calls without attempt metadata", () => {
  const root = tmp()
  const dir = path.join(root, "wf_legacy")
  writeRun(dir, {
    id: "wf_legacy",
    meta: { name: "legacy", description: "Old resumed run", phases: ["Read"] },
    args: null,
    source: "inline",
    status: "done",
    startedAt: 10,
    endedAt: 40,
    resumes: 2,
  })
  new Journal(dir).record({
    key: "old#0",
    label: "Read",
    phase: "Read",
    text: "Found it",
    tokens: 10,
    durationMs: 5,
    sessionId: "old-child",
  })
  const adapter = createWorkflowSource(root)
  adapter.load([root])
  const agent = adapter.source.snapshot().phases[0]!.groups[0]!.agents[0]!
  expect(agent.status).toBe("done")
  expect(agent.sessionId).toBe("old-child")
  expect(adapter.source.details(agent.id)!.summary.map(lineText)).toContain("Child session: old-child")
})

test.each(["original-child", undefined])(
  "cached calls preserve child session ID %s live and after reload",
  async (sessionId) => {
    const root = tmp()
    const adapter = createWorkflowSource(root)
    const group = fakeGroup({ name: "cached" }, () => ({ text: "must not spawn" }))
    const run = new WorkflowRun({
      id: "wf_cached",
      dir: path.join(root, "wf_cached"),
      source: `export const meta = { name: "cached", description: "Replay", phases: [] }
        return await agent("Read files")`,
      origin: "inline",
      args: null,
      group,
      cwd: root,
      home: root,
      previous: [
        {
          key: `${callHash("Read files", {})}#0`,
          label: "Read files",
          text: "Saved result",
          durationMs: 5,
          sessionId,
        },
      ],
      resumes: 1,
      roles: () => new Map(),
      git: async () => ({ ok: false, output: "" }),
      loadWorkflow: () => undefined,
      onChange: () => adapter.update(run),
    })
    run.start()
    await run.done
    expect(run.error).toBeUndefined()
    expect(run.result).toBe("Saved result")
    expect(group.spawned).toHaveLength(0)
    const saved = createWorkflowSource(root)
    saved.load([root])
    for (const source of [adapter.source, saved.source]) {
      const agent = source.snapshot().phases[0]!.groups[0]!.agents[0]!
      expect(agent.sessionId).toBe(sessionId)
      if (sessionId === undefined) expect(agent).not.toHaveProperty("sessionId")
      expect(agent).toMatchObject({ status: "done", cost: 0, progress: 1 })
      expect(source.details(agent.id)!.summary.map(lineText).join("\n")).toContain("cached")
    }
    expect(saved.source.snapshot().phases).toEqual(adapter.source.snapshot().phases)
  },
)

test("pre-spawn failures have no child session ID live or after reload", async () => {
  const root = tmp()
  const adapter = createWorkflowSource(root)
  const group = fakeGroup({ name: "invalid" }, () => ({ text: "must not spawn" }))
  const run = new WorkflowRun({
    id: "wf_invalid",
    dir: path.join(root, "wf_invalid"),
    source: `export const meta = { name: "invalid", description: "Invalid call", phases: [] }
      return await agent("Read files", { model: "invalid" })`,
    origin: "inline",
    args: null,
    group,
    cwd: root,
    home: root,
    roles: () => new Map(),
    git: async () => ({ ok: false, output: "" }),
    loadWorkflow: () => undefined,
    onChange: () => adapter.update(run),
  })
  run.start()
  await run.done
  expect(run.error).toContain("provider/model")
  expect(group.spawned).toHaveLength(0)
  const saved = createWorkflowSource(root)
  saved.load([root])
  for (const source of [adapter.source, saved.source]) {
    const agent = source.snapshot().phases[0]!.groups[0]!.agents[0]!
    expect(agent.status).toBe("failed")
    expect(agent).not.toHaveProperty("sessionId")
    expect(source.details(agent.id)!.summary.map(lineText)).toContain("Child session: none")
  }
  expect(saved.source.snapshot().phases).toEqual(adapter.source.snapshot().phases)
})

test("nested invocations keep separate groups and stable identities after reload", async () => {
  const root = tmp()
  const adapter = createWorkflowSource(root)
  const group = fakeGroup({ name: "nested" }, () => ({ text: "done", cost: 0 }))
  const run = new WorkflowRun({
    id: "wf_nested",
    dir: path.join(root, "wf_nested"),
    source: `export const meta = { name: "outer", description: "Nested calls", phases: ["Outer"] }
      phase("Outer")
      await workflow("child", {})
      return await workflow("child", {})`,
    origin: "inline",
    args: null,
    group,
    cwd: root,
    home: root,
    roles: () => new Map(),
    git: async () => ({ ok: false, output: "" }),
    loadWorkflow: () => `export const meta = { name: "child", description: "Child", phases: ["Inner"] }
      phase("Inner")
      return await agent("nested task")`,
    onChange: () => adapter.update(run),
  })
  run.start()
  await run.done
  const inner = adapter.source.snapshot().phases.find((phase) => phase.name.endsWith(" · Inner"))!
  expect(inner.groups.map((group) => group.name)).toEqual(["child#1", "child#2"])
  const saved = createWorkflowSource(root)
  saved.load([root])
  expect(saved.source.snapshot().phases).toEqual(adapter.source.snapshot().phases)
})

test("live call and completion changes notify the registry with coherent details", async () => {
  const root = tmp()
  const adapter = createWorkflowSource(root)
  const dashboard = registry()
  const unregister = dashboard.service.register(adapter.source)
  cleanup.push(unregister)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const group = fakeGroup({ name: "review" }, async () => {
    await gate
    return { text: "Checked", tokens: 25, cost: 0.03 }
  })
  const run = new WorkflowRun({
    id: "wf_live",
    dir: path.join(root, "wf_live"),
    source: `export const meta = { name: "review", description: "Review changes", phases: ["Verify"] }
      phase("Verify")
      return await agent("Check files", { label: "Check" })`,
    origin: "inline",
    args: null,
    group,
    cwd: root,
    home: root,
    roles: () => new Map(),
    git: async () => ({ ok: false, output: "" }),
    loadWorkflow: () => undefined,
    onChange: () => adapter.update(run),
  })
  run.start()
  while (!group.spawned.length) await Bun.sleep(2)
  const before = adapter.source
    .snapshot()
    .phases.flatMap((phase) => phase.groups.flatMap((item) => item.agents))[0]!
  expect(["queued", "running"]).toContain(before.status)
  expect(before.cost).toBeUndefined()
  expect(before.sessionId).toBe("s_child1")
  expect(adapter.source.details(before.id)!.summary.map(lineText)).toContain("Child session: s_child1")
  const changes = dashboard.changes
  release()
  await run.done
  const after = adapter.source
    .snapshot()
    .phases.flatMap((phase) => phase.groups.flatMap((item) => item.agents))[0]!
  expect(after).toMatchObject({
    id: before.id,
    sessionId: "s_child1",
    status: "done",
    cost: 0.03,
    progress: 1,
  })
  expect(dashboard.changes).toBeGreaterThan(changes)
  expect(adapter.source.details(after.id)!.logs.map(lineText)).toContain("Checked")
  expect(adapter.source.details(after.id)!.summary.map(lineText).join("\n")).toContain("Tokens: 25")
  const finished = createWorkflowSource(root)
  finished.load([root])
  expect(finished.source.snapshot().phases).toEqual(adapter.source.snapshot().phases)
})
