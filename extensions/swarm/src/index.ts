import { isAbsolute, resolve } from "node:path"
import type {
  CommandCandidate,
  CommandContext,
  Extension,
  ExtensionAPI,
  PendingNotice,
  SessionData,
  SpawnGroup,
  SpawnGroupOptions,
  ToolDefinition,
  ToolResult,
  UiApi,
  UserMessage,
} from "@amira/api"
import { textResult } from "@amira/api"
import { connectDashboardSource, createSwarmSource } from "./dashboard.ts"
import { readSettings, type SwarmLimits, type SwarmSettings, withOverrides } from "./limits.ts"
import { createSwarmRunner, type RunnerOwner } from "./runner.ts"
import { spendText, swarmSpend } from "./spend.ts"
import {
  checkRoster,
  type MemberSpec,
  reportText,
  Swarm,
  type SwarmSnapshot,
  swarmsFromRecords,
} from "./swarm.ts"
import {
  memberLine,
  READONLY_VIEW_KIND,
  readonlySwarmView,
  type SwarmViewData,
  swarmView,
  timelineLine,
  VIEW_KIND,
} from "./view.ts"
import { isWorkflowRunner } from "./workflows.ts"

export { Blackboard } from "./blackboard.ts"
export {
  DEFAULT_LIMITS,
  readSettings,
  type SwarmLimits,
  type SwarmSettings,
} from "./limits.ts"
export type {
  RunnerCapabilities,
  RunnerOwner,
  SwarmRunner,
  SwarmRunReport,
  SwarmRunSnapshot,
  SwarmStartRequest,
} from "./runner.ts"
export * from "./swarm.ts"
export { READONLY_VIEW_KIND, readonlySwarmView, swarmView, VIEW_KIND } from "./view.ts"

export const SWARM_TOOL = "swarm"
/** The key a swarm's records go under in the session (SessionData). */
export const DATA_KEY = "swarm"
/** Main-session tools stay excluded; members use their own workflow service tools (D108). */
const MEMBER_EXCLUDED = [SWARM_TOOL, "workflow"]

/** Whether a user's message asks for a swarm. */
export function asksForSwarm(text: string): boolean {
  return /\bswarm\b|蜂群/i.test(text)
}

const notice = (text: string, display: string): UserMessage => ({
  role: "user",
  content: [{ type: "text", text }],
  display: { text: display, origin: "swarm" },
})

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

interface Live {
  swarm: Swarm
  /** The top-level session that started it. */
  owner: string
  /** Service runs follow the caller's lifetime, never main-session switch events. */
  bound?: boolean
  settled?: boolean
  /** The report its commander expects, until it is delivered. */
  final?: PendingNotice
  /**
   * Its commander's conversation was closed (/clear, /resume, the session ended): nothing is
   * delivered to it any more, since that would run a turn nobody sees.
   */
  orphaned?: boolean
}

/** Where a swarm starts from: the swarm tool of the main session, or a command. */
interface Launch {
  sessionId?: string
  owner?: RunnerOwner
  cwd?: string
  goal: string
  members: MemberSpec[]
  limits?: Record<string, unknown>
  toolCallId?: string
  createGroup(opts: SpawnGroupOptions): SpawnGroup
  expectNotice?: () => PendingNotice
  data?: SessionData
  ui: UiApi
  signal?: AbortSignal
  /**
   * Who wants the swarm: "user" when the message the turn answers asks for one (or came from
   * /swarm <goal>), else "model" (the model proposes it). Shown in the confirmation.
   */
  initiator: "user" | "model"
}

/** A goal as the "declined" memory compares it: case and spacing do not make it another. */
const goalKey = (goal: string) =>
  oneLine(goal)
    .toLowerCase()
    .replace(/[\s.!?。！？]+$/u, "")

type Params = {
  action?: string
  goal?: string
  members?: MemberSpec[]
  to?: string
  text?: string
  limits?: Record<string, unknown>
}

export function createSwarmExtension(): Extension {
  return (api: ExtensionAPI) => {
    const swarms = new Map<string, Live>()
    let root: string | undefined
    /** The user asked for a swarm in the message the current turn answers. */
    let explicit = false
    /** The user typed `/swarm <goal>`: the turn it asked for counts as asking for a swarm. */
    let requested = false
    /** Goals the user turned down in this session: the model may not propose them again unasked. */
    const declined = new Set<string>()
    let historical: SwarmSnapshot[] = []
    let seq = 0
    let starting = false
    const lifetime = new AbortController()
    let rootLifetime = new AbortController()
    let runnerChanged = (_runId: string) => {}

    const settings = (): SwarmSettings =>
      readSettings(api.settings.extensions?.[DATA_KEY], (problem) =>
        api.reportError(`swarm settings: ${problem}`),
      )

    const live = (): Live | undefined => [...swarms.values()].reverse().find((l) => l.swarm.live)

    const dashboard = createSwarmSource(api.cwd, () => {
      const current = [...swarms.values()].filter((entry) => !entry.orphaned && entry.owner === (root ?? ""))
      const snapshots = current.map((entry) => entry.swarm.snapshot())
      const ids = new Set(snapshots.map((snapshot) => snapshot.id))
      return [...historical.filter((snapshot) => !ids.has(snapshot.id)), ...snapshots]
    })
    // Connect after the read helpers below are initialized: registration can synchronously render.
    const changed = () => {
      dashboard.changed()
      api.requestRender()
    }

    const launch = async (l: Launch): Promise<Swarm | string> => {
      if (lifetime.signal.aborted) return "The swarm extension was unloaded; no swarm started."
      const busy = [...swarms.values()].find((entry) => !entry.settled)
      if (starting || busy)
        return "A swarm is running, stopping or awaiting confirmation; stop it or wait for it to finish."
      // Reserve before awaiting confirmation, for tool and service starts alike.
      starting = true
      const owner = l.owner?.sessionId ?? l.sessionId ?? root ?? ""
      const signal = AbortSignal.any([
        lifetime.signal,
        ...(l.signal ? [l.signal] : []),
        ...(l.owner ? [l.owner.signal] : [rootLifetime.signal]),
      ])
      l = { ...l, signal }
      try {
        if (signal.aborted) return "The swarm start was cancelled."
        const s = settings()
        if (s.enabled === "never")
          return "Swarms are turned off in settings (extensions.swarm.enabled: never)."
        if (live()) return `Swarm ${live()!.swarm.id} is still running; stop it first or talk to its members.`
        const goal = typeof l.goal === "string" ? oneLine(l.goal) : ""
        if (!goal) return '"goal" is required.'
        if (l.initiator === "model" && declined.has(goalKey(goal))) {
          return "The user already declined a swarm for this goal in this session, so it was not proposed again. Do not propose it again, reworded or with another roster; carry on without it (e.g. with the agent tool) unless the user asks for a swarm."
        }
        const members = (l.members ?? []).map((m) => ({
          ...m,
          name: typeof m?.name === "string" ? m.name.trim() : (m?.name as string),
          role: typeof m?.role === "string" ? oneLine(m.role) : (m?.role as string),
        }))
        const problem = checkRoster(members, s.maxMembers)
        if (problem) return problem
        const limits = withOverrides(s.limits, l.limits)
        // RunnerOwner deliberately grants no mutable root-session access. Ask in mode policy.
        const auto = !l.owner && s.enabled === "mode" && api.session?.()?.info().permissions?.mode === "auto"
        if (s.enabled === "ask" || (s.enabled === "mode" && !auto)) {
          const roster = members
            .map((m) => `  ${m.name} (${m.role}): ${clip(oneLine(m.brief), 100)}`)
            .join("\n")
          // The swarm's own budget, else the session's: what stops it spending more.
          const cap = limits.budget ?? api.settings.budget
          const budget = [
            cap?.tokens !== undefined ? `${cap.tokens.toLocaleString("en-US")} tokens` : "",
            cap?.costUsd !== undefined ? `$${cap.costUsd}` : "",
          ].filter(Boolean)
          let cancel!: () => void
          const cancelled = new Promise<undefined>((done) => {
            cancel = () => done(undefined)
            signal.addEventListener("abort", cancel, { once: true })
            if (signal.aborted) cancel()
          })
          const ok = await Promise.race([
            l.ui.confirm(
              `Start a swarm of ${members.length} agents?`,
              [
                l.initiator === "user" ? "You asked for this swarm." : "The model proposes this swarm.",
                `Goal: ${goal}`,
                "",
                roster,
                "",
                `Agents: ${members.length}${limits.maxConcurrent ? `, ${limits.maxConcurrent} at a time` : ", all at once"}; ${countLimits(limits)}.`,
                `Cost: ${budget.length ? `stops at ${budget.join(" or ")}` : "no cost cap"}.`,
                "Files: the members work in your working tree and can change your files.",
              ].join("\n"),
              { signal, sessionId: owner },
            ),
            cancelled,
          ]).finally(() => signal.removeEventListener("abort", cancel))
          if (signal.aborted) return "The swarm start was cancelled."
          if (ok !== true) {
            if (!l.owner) declined.add(goalKey(goal))
            // The user's ask is used up: asking again is what lets this goal be proposed again.
            explicit = false
            requested = false
            // The user said no to the model's proposal: tell them how to start it after all.
            if (l.initiator === "model") {
              api.notify(
                `Swarm not started; it will not be proposed again for this goal in this session. To start it yourself, run /swarm ${clip(goal, 200)}.`,
              )
            }
            if (ok === false)
              return "The user declined the swarm, so it did not start. Do not propose a swarm for this goal again in this session unless the user asks for one; carry on without it (e.g. with the agent tool), or ask the user how they want to proceed."
            // After /swarm <goal> the user already did the first; only the setting is left to suggest.
            const how =
              l.initiator === "user"
                ? `The user can set extensions.swarm.enabled to "always" in settings.json to start swarms without confirming.`
                : `To start it themselves, the user can run /swarm ${clip(goal, 200)} in the interactive UI, or set extensions.swarm.enabled to "always" in settings.json to start swarms without confirming.`
            return `Nobody confirmed the swarm, so it did not start: the confirmation was dismissed, or nobody can answer it here (print mode, or an rpc client that does not answer dialogs). Do not propose it again in this session unless the user asks. ${how}`
          }
        }
        if (signal.aborted) return "The swarm start was cancelled."
        let group: SpawnGroup
        try {
          group = l.createGroup({
            name: `swarm: ${clip(goal, 40)}`,
            ...(limits.maxConcurrent ? { maxConcurrent: limits.maxConcurrent } : {}),
            ...(limits.budget ? { budget: limits.budget } : {}),
            ...(limits.maxTurnsPerMember ? { maxTurnsPerAgent: limits.maxTurnsPerMember } : {}),
            maxAgents: members.length * 4,
          })
        } catch (err) {
          return `The swarm could not start: ${err instanceof Error ? err.message : String(err)}`
        }
        if (signal.aborted) {
          group.end("the swarm start was cancelled")
          await group.ended()
          return "The swarm start was cancelled."
        }
        const id = `sw${Date.now().toString(36).slice(-5)}${++seq}`
        let final: PendingNotice | undefined
        const data = l.data
        let entry: Live | undefined
        let swarm: Swarm
        try {
          final = l.expectNotice?.()
          const service = s.memberWorkflows.enabled ? api.useService?.("workflow.runner") : undefined
          const runner = isWorkflowRunner(service) ? service : undefined
          swarm = new Swarm({
            id,
            goal,
            members,
            limits,
            commanderDigest: s.commanderDigest,
            tracksCommanderTurns: true,
            group,
            ...(runner || l.owner
              ? {
                  workflows: {
                    runner,
                    limits: s.memberWorkflows,
                    ...(l.owner
                      ? {
                          bound: {
                            cwd: l.cwd!,
                            owner: { ...l.owner, signal },
                            current: () => api.useService?.("workflow.runner"),
                          },
                        }
                      : {}),
                  },
                }
              : {}),
            spawn: {
              excludeTools: MEMBER_EXCLUDED,
              context: "fresh",
              ...(l.cwd ? { cwd: l.cwd, isolation: "none" as const } : {}),
              ...(l.toolCallId ? { toolCallId: l.toolCallId } : {}),
            },
            hooks: {
              changed: () => {
                changed()
                runnerChanged(id)
              },
              record: (rec) => {
                data?.append(DATA_KEY, rec)
                if (owner === (root ?? "") && !entry?.orphaned) historical = pastSwarms(data)
              },
              ownUsage: (id) => {
                const session = api.session?.()
                if (session?.info().id !== owner) return undefined
                return session.subagents?.().find((child) => child.id === id)?.usage
              },
              toCommander: (messages) => {
                if (entry?.orphaned || !messages.length) return
                if (messages.length === 1) {
                  const { from, text } = messages[0]!
                  l.expectNotice?.()?.deliver(
                    notice(
                      `[swarm ${id} · message from ${from}] ${text}\n\n(If it needs an answer, give it with the swarm tool: action "message", to "${from}". Otherwise just end your turn.)`,
                      `✉️ swarm · ${from}: ${clip(oneLine(text), 160)}`,
                    ),
                  )
                  return
                }
                const names = [...new Set(messages.map((m) => m.from))]
                const body =
                  `[swarm ${id} · ${messages.length} messages from members]` +
                  messages.map((m) => `\n\n[from ${m.from}] ${m.text}`).join("") +
                  `\n\n(If any needs an answer, answer it with the swarm tool: action message, to the member. Otherwise just end your turn.)`
                l.expectNotice?.()?.deliver(
                  notice(body, `✉️ swarm · ${messages.length} messages from ${clip(names.join(", "), 160)}`),
                )
              },
              askStuck: async (question, signal) => {
                const answer = await l.ui.select(question, ["Keep going", "Stop the swarm"], {
                  signal: AbortSignal.any([signal, l.signal!]),
                  sessionId: owner,
                })
                return answer === "Keep going" ? "continue" : answer === undefined ? undefined : "stop"
              },
            },
          })
        } catch (err) {
          group.end("the swarm could not start")
          await group.ended()
          final?.cancel()
          return `The swarm could not start: ${err instanceof Error ? err.message : String(err)}`
        }
        requested = false
        const started: Live = { swarm, owner, bound: !!l.owner, ...(final ? { final } : {}) }
        entry = started
        swarms.set(id, started)
        const abort = () =>
          void swarm.stop(
            lifetime.signal.aborted
              ? "swarm extension unloaded"
              : !l.owner && typeof signal.reason === "string"
                ? signal.reason
                : "its owner cancelled",
          )
        signal.addEventListener("abort", abort, { once: true })
        if (signal.aborted) abort()
        if (auto) api.notify(`Swarm ${id} started without asking: permission mode is auto.`)
        void swarm.done.then((report) => {
          started.settled = true
          signal.removeEventListener("abort", abort)
          changed()
          runnerChanged(id)
          if (started.orphaned) return
          final?.deliver(notice(reportText(report), `◆ swarm ${id} ended: ${clip(report.reason, 80)}`))
        })
        changed()
        return swarm
      } catch (error) {
        return `The swarm could not start: ${error instanceof Error ? error.message : String(error)}`
      } finally {
        starting = false
      }
    }

    const service = createSwarmRunner(
      async (request, owner) => {
        if (!request || typeof request.cwd !== "string" || !isAbsolute(request.cwd))
          return "An absolute cwd is required for a bound swarm."
        if (!owner?.sessionId || !owner.label || !owner.signal || typeof owner.createGroup !== "function")
          return "A bound swarm requires an owner session, label, signal and createGroup."
        if (!request.startedBy?.sessionId || !request.startedBy.label)
          return "A bound swarm requires startedBy sessionId and label."
        return launch({
          ...request,
          cwd: resolve(request.cwd),
          owner,
          createGroup: (options) => owner.createGroup(options),
          ui: api.ui,
          initiator: "user",
        })
      },
      (message) => api.reportError(message),
      () => {
        if (lifetime.signal.aborted) return { reason: "The swarm extension was unloaded." }
        return settings().enabled === "never"
          ? { reason: "Swarms are turned off in settings (extensions.swarm.enabled: never)." }
          : true
      },
    )
    runnerChanged = service.changed
    api.provideService?.("swarm.runner", service.runner)
    api.onUnload?.(() => {
      lifetime.abort()
      for (const entry of swarms.values()) {
        entry.orphaned = true
        entry.final?.cancel()
        if (entry.swarm.live) void entry.swarm.stop("swarm extension unloaded")
      }
    })

    const statusText = (s: SwarmSnapshot, tail = 20): string => {
      const spent = spendText(swarmSpend(s.members))
      const lines = [
        `Swarm ${s.id} · ${s.state}${s.endReason ? ` (${s.endReason})` : ""} · ${s.messages} messages · ${s.tokens ?? 0} tokens`,
        ...(spent ? [`Spent so far: ${spent} (members only; your own turns are not counted).`] : []),
        `Goal: ${s.goal}`,
        "",
        "Members:",
        ...s.members.map((m) => memberLine(m).text),
        "",
        `Blackboard keys: ${s.board.map((e) => `${e.key} (${e.value.length} chars, by ${e.by})`).join(", ") || "none"}`,
        "",
        `Timeline (last ${Math.min(tail, s.timeline.length)} of ${s.timeline.length}):`,
        ...s.timeline.slice(-tail).map((e) => clip(timelineLine(e).text, 300)),
      ]
      return lines.join("\n")
    }

    const tool: ToolDefinition<Params> = {
      name: SWARM_TOOL,
      description:
        'Run and control a swarm: long-lived sub-agents sharing a blackboard and messages. Use it for sustained collaboration; for one-off tasks use the agent tool. Swarms cost much more than one agent: every member re-reads its own growing context on each step. Do not start one for a task a single agent can finish in about 10 steps, or whose parts depend on each other in sequence. Start the smallest team that covers the independent parts: usually 2 members, 3 at most unless the user asks for more; each member must have a distinct, parallel part. A member that only reviews or checks can join later via a message from you rather than at start. action "start" takes "goal" and 2+ "members" ({name, role, brief, model?}). Start confirmation follows extensions.swarm.enabled and permission mode (default: auto starts without asking, otherwise confirm). Never repropose a declined goal unless the user asks. Starts return immediately; member messages and the final report arrive automatically, so end your turn instead of waiting. "message" sends "text" to member "to" or "all"; "status" shows members, blackboard keys and timeline. "pause"/"resume" hold/deliver messages for member "to" or "all" (omitted means all); "stop_member" requires one member "to"; "stop" ends the swarm. Controls need no confirmation. You may pause or stop swarms you started when no longer useful, stuck, or the user asks; tell the user when you do.',
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["start", "message", "status", "pause", "resume", "stop_member", "stop"],
          },
          goal: { type: "string", description: "start: what the swarm must produce." },
          members: {
            type: "array",
            description: "start: the roster. Prefer 2; 3 at most unless the user asks for more.",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: 'A short name the others use, e.g. "writer".' },
                role: { type: "string", description: 'A word or two, e.g. "researcher".' },
                brief: { type: "string", description: "Its part of the work, and whom it hands results to." },
                model: { type: "string", description: '"provider/model"; default yours.' },
              },
              required: ["name", "role", "brief"],
            },
          },
          to: {
            type: "string",
            description:
              'message: a member or "all". pause/resume: a member or "all" (omitted means all). stop_member: one member, required.',
          },
          text: { type: "string", description: "message: what to tell it." },
          limits: {
            type: "object",
            description:
              "start: lower limits than the settings' (max_messages, max_messages_per_member, max_turns_per_member).",
          },
        },
        required: ["action"],
      },
      concurrency: "serial",
      // Only the user's own session starts swarms (D81): no sub-agent is offered this tool.
      mainOnly: true,
      async execute(p, ctx): Promise<ToolResult> {
        const session = ctx.session
        const action = p.action ?? "start"
        if (action === "start") {
          if (!session?.createGroup || session.depth > 0) {
            return textResult("A swarm can only be started from the main session.", true)
          }
          const r = await launch({
            sessionId: session.sessionId,
            goal: p.goal ?? "",
            members: p.members ?? [],
            ...(p.limits ? { limits: p.limits } : {}),
            toolCallId: ctx.toolCallId,
            createGroup: (o) => session.createGroup!(o),
            ...(session.expectNotice ? { expectNotice: () => session.expectNotice!() } : {}),
            ...(session.data ? { data: session.data } : {}),
            ui: api.ui,
            signal: ctx.signal,
            initiator: explicit || requested ? "user" : "model",
          })
          if (typeof r === "string") return textResult(r, true)
          return {
            content: [
              {
                type: "text",
                text: `Started swarm ${r.id} with ${r.names().join(", ")}. It runs in the background: members' messages to you and its final report come back by themselves. End your turn now; use action "status" to look in, "message" to talk to a member, "stop" to end it.`,
              },
            ],
            details: { swarm: r.id, members: r.names() },
          }
        }
        const l = live()
        if (action === "status") {
          const s = l?.swarm.snapshot() ?? pastSwarms(session?.data).at(-1)
          return s ? textResult(statusText(s)) : textResult("No swarm has run in this session.", true)
        }
        if (!l) return textResult("No swarm is running.", true)
        if (action === "message") {
          if (isAll(p.to ?? "")) {
            const sent = l.swarm.tellAll(p.text ?? "", "commander")
            return typeof sent === "string"
              ? textResult(sent, true)
              : textResult(`Sent to all (${sent} member${sent === 1 ? "" : "s"}).`)
          }
          const problem = l.swarm.tell("commander", p.to ?? "", p.text ?? "")
          return problem ? textResult(problem, true) : textResult(`Sent to ${p.to}.`)
        }
        if (action === "pause" || action === "resume") {
          const name = p.to === undefined || isAll(p.to) ? undefined : p.to
          const problem = action === "pause" ? l.swarm.pause(name) : l.swarm.resume(name)
          return problem
            ? textResult(problem, true)
            : textResult(`${action === "pause" ? "Paused" : "Resumed"} ${name ?? `swarm ${l.swarm.id}`}.`)
        }
        if (action === "stop_member") {
          if (!p.to || isAll(p.to)) return textResult('"to" must name one member to stop, not "all".', true)
          const problem = l.swarm.stopMember(p.to, "stopped by the commander")
          return problem ? textResult(problem, true) : textResult(`Stopping ${p.to}.`)
        }
        if (action === "stop") {
          void l.swarm.stop("stopped by the commander")
          return textResult(`Stopping swarm ${l.swarm.id}; its report follows.`)
        }
        return textResult(
          `Unknown action "${action}": use start, message, status, pause, resume, stop_member or stop.`,
          true,
        )
      },
    }

    const pastSwarms = (data: SessionData | undefined): SwarmSnapshot[] => {
      try {
        return swarmsFromRecords(data?.read(DATA_KEY) ?? [])
      } catch {
        return []
      }
    }

    // Registration can synchronously render. Reconstruct once, never from source reads.
    const initialSession = api.session?.()
    root = initialSession?.info().id
    historical = pastSwarms(initialSession?.data)
    connectDashboardSource(api, dashboard.source)

    /** A swarm by id (or the newest one): live, or read back from the session. */
    const find = (ctx: CommandContext, id?: string): SwarmViewData | undefined => {
      const l = id ? swarms.get(id) : (live() ?? [...swarms.values()].at(-1))
      if (l) {
        const s = l.swarm
        return {
          snapshot: () => s.snapshot(),
          control: {
            tell: (to, text) => s.tell("user", to, text),
            tellAll: (text) => s.tellAll(text),
            pause: (name) => s.pause(name),
            resume: (name) => s.resume(name),
            stopMember: (name) => s.stopMember(name),
            stop: () => void s.stop(),
          },
        }
      }
      const past = pastSwarms(ctx.session.data)
      const snap = id ? past.find((s) => s.id === id) : past.at(-1)
      return snap ? { snapshot: () => snap } : undefined
    }

    const tellFromUser = (ctx: CommandContext, name: string, text: string) => {
      const l = live()
      if (!l) throw new Error("no swarm is running")
      const problem = l.swarm.tell("user", name, text)
      if (problem) throw new Error(problem)
      const m = l.swarm.member(name)
      ctx.print(`✉️ you → ${m?.name ?? name}${m?.status === "paused" ? " (held until it is resumed)" : ""}`)
    }

    /** `@all <text>` and `/swarm msg all <text>`: one message to every member. */
    const tellAllFromUser = (ctx: CommandContext, text: string) => {
      const l = live()
      if (!l) throw new Error("no swarm is running")
      const sent = l.swarm.tellAll(text)
      if (typeof sent === "string") throw new Error(sent)
      ctx.print(`✉️ you → all (${sent} member${sent === 1 ? "" : "s"})`)
    }

    /** Whether `name` (after @ or `/swarm msg`) means every member. */
    const isAll = (name: string) => name.toLowerCase() === "all"

    api.registerCommand({
      name: "swarm",
      description: "Ask for a swarm, or watch, message, pause and stop the running one",
      args: {
        hint: "<goal> | view [id] | list | msg <name|all> <text> | pause [name] | resume [name] | stop [name]",
        complete: (): CommandCandidate[] => {
          const names = live()?.swarm.names() ?? []
          return [
            { value: "view", description: "the live timeline and members" },
            { value: "list", description: "swarms of this session" },
            { value: "stop", description: "stop the swarm (or one member)" },
            { value: "pause", description: "hold a member's messages (or the whole swarm's)" },
            { value: "resume", description: "deliver what was held" },
            ...(names.length ? [{ value: "msg all ", description: "message every member" }] : []),
            ...names.map((n) => ({ value: `msg ${n} `, description: `message ${n}` })),
          ]
        },
      },
      async run(text, ctx) {
        const [first = "", ...rest] = text.split(/\s+/)
        const name = rest[0]
        const l = live()
        switch (first) {
          case "":
          case "list": {
            const all = [
              ...pastSwarms(ctx.session.data).filter((s) => !swarms.has(s.id)),
              ...[...swarms.values()].map((x) => x.swarm.snapshot()),
            ]
            if (!all.length) {
              ctx.print("No swarm has run in this session. /swarm <goal> asks for one.")
              return
            }
            ctx.print(
              all
                .map(
                  (s) =>
                    `${s.id} · ${s.state} · ${s.members.map((m) => m.name).join(", ")} · ${clip(s.goal, 60)}`,
                )
                .join("\n"),
            )
            return
          }
          case "view": {
            const data = find(ctx, name)
            if (!data)
              throw new Error(name ? `no swarm ${name} in this session` : "no swarm has run in this session")
            if (!ctx.openView) {
              ctx.print(statusText(data.snapshot()!))
              return
            }
            ctx.openView({ kind: data.control ? VIEW_KIND : READONLY_VIEW_KIND, data })
            return
          }
          case "stop": {
            if (!l) throw new Error("no swarm is running")
            if (name) {
              const problem = l.swarm.stopMember(name)
              if (problem) throw new Error(problem)
              ctx.print(`Stopping ${name}.`)
              return
            }
            void l.swarm.stop("stopped by the user")
            ctx.print(`Stopping swarm ${l.swarm.id}.`)
            return
          }
          case "pause":
          case "resume": {
            if (!l) throw new Error("no swarm is running")
            const problem = first === "pause" ? l.swarm.pause(name) : l.swarm.resume(name)
            if (problem) throw new Error(problem)
            ctx.print(`${first === "pause" ? "Paused" : "Resumed"} ${name ?? `swarm ${l.swarm.id}`}.`)
            return
          }
          case "msg": {
            if (!name || rest.length < 2) throw new Error("usage: /swarm msg <name|all> <text>")
            const body = text.slice(text.indexOf(name) + name.length).trim()
            if (isAll(name)) tellAllFromUser(ctx, body)
            else tellFromUser(ctx, name, body)
            return
          }
        }
        // Anything else is a goal: the model designs the roster and starts it.
        if (settings().enabled === "never")
          throw new Error("swarms are turned off in settings (extensions.swarm.enabled)")
        requested = true
        explicit = true
        await ctx.session.send(
          `Use a swarm (the swarm tool) for this task: ${text}\n\nPick 2 to 4 members with distinct roles and clear briefs (who writes what to the blackboard, and who hands results to whom), then start it.`,
          { display: { text: `/swarm ${text}` } },
        )
      },
    })

    api.registerInputHandler({
      name: "swarm",
      claims(text) {
        const l = live()
        const m = /^@([A-Za-z][\w-]*)[\s:,]+\S/.exec(text)
        return !!(l && m && (isAll(m[1]!) || l.swarm.member(m[1]!)))
      },
      run(text, ctx) {
        const m = /^@([A-Za-z][\w-]*)[\s:,]+([\s\S]+)$/.exec(text)!
        if (isAll(m[1]!)) tellAllFromUser(ctx, m[2]!)
        else tellFromUser(ctx, m[1]!, m[2]!)
      },
    })

    api.registerView(swarmView)
    api.registerView(readonlySwarmView)
    api.registerTool(tool)
    api.registerStatusItem({
      id: "swarm",
      align: "right",
      tone: "accent",
      text() {
        const l = live()
        if (!l) return undefined
        const s = l.swarm.snapshot()
        const working = s.members.filter((m) => m.status === "working").length
        return `swarm ${working}/${s.members.length} working${s.state === "paused" ? " · paused" : ""}`
      },
    })

    /** Stops a swarm whose commander is gone, without delivering anything to it. */
    const orphan = (l: Live, reason: string) => {
      l.orphaned = true
      l.final?.cancel()
      if (l.swarm.live) void l.swarm.stop(reason)
    }
    api.on("session.start", (e) => {
      if (e.parentSessionId !== undefined) return
      rootLifetime.abort("its session was closed")
      rootLifetime = new AbortController()
      root = e.sessionId
      const session = api.session?.()
      historical = pastSwarms(session?.info().id === root ? session.data : undefined)
      // Switch the cached session before orphaning: stopping can synchronously notify views.
      for (const l of swarms.values()) if (!l.bound && l.owner !== root) orphan(l, "its session was closed")
      changed()
      explicit = false
      requested = false
      declined.clear()
    })
    api.on("session.end", (e) => {
      if (e.parentSessionId !== undefined) return
      historical = []
      if (e.sessionId === root) rootLifetime.abort("the session ended")
      for (const l of swarms.values()) if (!l.bound && l.owner === e.sessionId) orphan(l, "the session ended")
      changed()
    })
    api.on("turn.end", (e) => {
      // A commander's turn ended: a swarm waiting for it to handle its members' messages may end.
      for (const l of swarms.values())
        if (l.swarm.live && l.owner === e.sessionId) l.swarm.commanderTurnEnded()
      // `/swarm <goal>` lets the start of the turn it asked for through, not a later one.
      if (e.parentSessionId === undefined && (!root || e.sessionId === root)) requested = false
    })
    api.on("turn.start", (e) => {
      if (e.parentSessionId !== undefined || (root && e.sessionId !== root)) return
      const prompt = e.data.prompt
      // A notice (a swarm's or a sub-agent's report) is not the user asking.
      if (prompt.display?.origin) return
      // The turn `/swarm <goal>` asked for (it may have waited behind a running one).
      if (/^\/swarm\s+\S/.test(prompt.display?.text ?? "")) requested = true
      const text = prompt.content.map((b) => (b.type === "text" ? b.text : "")).join("")
      explicit = requested || asksForSwarm(text) || asksForSwarm(prompt.display?.text ?? "")
    })
    api.on("turn.steer", (e) => {
      if (e.parentSessionId !== undefined || (root && e.sessionId !== root) || e.data.state !== "queued")
        return
      const m = e.data.message
      const text = m.content.map((b) => (b.type === "text" ? b.text : "")).join("")
      if (!m.display?.origin && asksForSwarm(text)) explicit = true
    })
  }
}

export default createSwarmExtension()

/** The count limits for the start confirmation: "no turn or message limits" when none are set. */
function countLimits(limits: SwarmLimits): string {
  const each = [
    limits.maxTurnsPerMember !== undefined ? `up to ${limits.maxTurnsPerMember} turns` : "",
    limits.maxMessagesPerMember !== undefined ? `up to ${limits.maxMessagesPerMember} messages` : "",
  ].filter(Boolean)
  const all = limits.maxMessages !== undefined ? `${limits.maxMessages} messages in all` : ""
  if (!each.length && !all) return "no turn or message limits"
  return [each.length ? `each works ${each.join(" and sends ")}` : "", all].filter(Boolean).join("; ")
}
