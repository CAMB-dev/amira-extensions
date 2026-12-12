import {
  addUsage,
  type ChildSession,
  type ChildState,
  type SpawnGroup,
  type SpawnOptions,
  type SubagentResult,
  type ToolDefinition,
  textResult,
  type Usage,
  type UserMessage,
} from "@amira/api"
import { Blackboard, type BoardEntry, type BoardWrite, MAX_VALUE_CHARS } from "./blackboard.ts"
import type { SwarmLimits } from "./limits.ts"
import { spendText, swarmSpend } from "./spend.ts"
import {
  type BoundWorkflow,
  type MemberWorkflowSettings,
  MemberWorkflows,
  type WorkflowRunner,
} from "./workflows.ts"

/** One member of a swarm, as the commander describes it. */
export interface MemberSpec {
  /** What the others call it: letters, digits, - and _, e.g. "writer". */
  name: string
  /** A word or two for what it does, e.g. "researcher". */
  role: string
  /** Its part of the work, in a few sentences. */
  brief: string
  /** "provider/model"; default the commander's. */
  model?: string
}

/** Who sent a message: a member's name, or the user or the commander. */
export type Sender = string

export type TimelineKind = "start" | "message" | "board" | "finish" | "note" | "end"

/** One thing that happened in a swarm, as its timeline shows it. */
export interface TimelineEntry {
  seq: number
  at: number
  kind: TimelineKind
  from?: string
  to?: string
  key?: string
  text: string
}

/** What a swarm keeps in the session (SessionData, under the key "swarm"), in order. */
export type SwarmRecord =
  | {
      type: "start"
      swarm: string
      goal: string
      members: (MemberSpec & { sessionId?: string })[]
      at: number
    }
  | { type: "board"; swarm: string; write: BoardWrite }
  | { type: "message"; swarm: string; from: string; to: string; text: string; at: number }
  | { type: "finish"; swarm: string; member: string; result: string; at: number }
  | { type: "stop-member"; swarm: string; member: string; reason: string; at: number }
  | {
      type: "end"
      swarm: string
      reason: string
      at: number
      report: string
      /** Optional for records written before 0.1.5. Own usage, not descendants'. */
      members?: MemberReport[]
      tokens?: number
      messages?: number
    }

/** Own reported usage only; omitted fields are unknown, not zero. */
export interface MemberMetrics {
  /** Effective model from the child handle, not merely the requested role default. */
  model?: string
  sessionId?: string
  startedAt?: number
  usage?: Usage
  tokens?: number
  cost?: number
  durationMs?: number
  error?: string
  /** Explicit member termination, unlike the swarm's normal idle shutdown. */
  stopReason?: string
}

/** A member as views and list_agents show it. */
export interface MemberView extends MemberMetrics {
  name: string
  role: string
  /** Its sub-agent's state, or "paused" while the user holds its messages. */
  status: ChildState | "paused"
  turns: number
  messagesSent: number
  brief?: string
  outcome?: SubagentResult["status"]
  /** The member's most recent model reply, when observed. */
  lastMessage?: string
  /** Own tool activity only, never descendants' events. */
  currentTools?: { id: string; name: string }[]
  lastAction?: string
  events?: { seq: number; at: number; text: string }[]
  /** What it handed in with finish, if it did. */
  result?: string
  /** Why it ended, once it did. */
  note?: string
  /** It finished and the swarm wound it down normally once every member was idle. */
  woundDown?: boolean
}

export type SwarmState = "running" | "paused" | "ending" | "ended"

/** What a swarm view shows: a live swarm, or one read back from the session. */
export interface SwarmSnapshot {
  id: string
  goal: string
  state: SwarmState
  startedAt: number
  endedAt?: number
  endReason?: string
  members: MemberView[]
  board: BoardEntry[]
  timeline: TimelineEntry[]
  /** Messages the members sent. */
  messages: number
  /** Tokens the swarm's agents used, when known. */
  tokens?: number
}

export interface MemberReport extends MemberMetrics {
  lastAction?: string
  events?: MemberView["events"]
  name: string
  role: string
  status: SubagentResult["status"]
  result?: string
  /** Its last reply. */
  text: string
  turns: number
  messagesSent?: number
  note?: string
  woundDown?: boolean
}

/** How a swarm ended, for its commander. */
export interface SwarmReport {
  id: string
  goal: string
  reason: string
  members: MemberReport[]
  board: BoardEntry[]
  messages: number
  tokens: number
  durationMs: number
  /** Messages that never reached their member because the swarm ended first. */
  undelivered: number
}

export interface SwarmHooks {
  /** Members wrote to the commander: one or more messages, oldest first. */
  toCommander?(messages: { from: string; text: string }[]): void
  /** Something changed: frontends redraw. */
  changed?(): void
  /** Keeps a record in the session. */
  record?(rec: SwarmRecord): void
  /** Authoritative own usage from the public session listing, read only on usage events. */
  ownUsage?(sessionId: string): Usage | undefined
  /**
   * The swarm went round without progress and is paused: what to do. Undefined (nobody could
   * answer) stops it.
   */
  askStuck?(question: string, signal: AbortSignal): Promise<"continue" | "stop" | undefined>
}

export interface SwarmOptions {
  id: string
  goal: string
  members: MemberSpec[]
  limits: SwarmLimits
  /** The group its members are spawned in; the swarm ends it when it ends. */
  group: SpawnGroup
  /** Added to every member's spawn options: tools to leave out, the calling tool's id. */
  spawn?: Pick<SpawnOptions, "excludeTools" | "toolCallId" | "tools" | "cwd" | "context"> & {
    /** Local runner policy; public spawn groups already operate without role worktrees. */
    isolation?: "none"
  }
  hooks?: SwarmHooks
  /** How members' non-urgent messages to the commander are collected; on by default. */
  commanderDigest?: { enabled: boolean; maxWaitMs: number }
  /**
   * The host reports the end of each commander turn (`commanderTurnEnded`). Then the swarm does
   * not end while the commander is handling messages it was just given, so it can still answer.
   */
  tracksCommanderTurns?: boolean
  /** Bound runs expose a disabled tool with a reason when the optional service is incompatible. */
  workflows?: { runner?: WorkflowRunner; limits: MemberWorkflowSettings; bound?: BoundWorkflow }
}

/** Names a member may have. */
export const MEMBER_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
/** Names that are not members. */
export const RESERVED_NAMES = new Set(["commander", "user", "all", "swarm"])
/** Longest message, in characters. */
export const MAX_MESSAGE_CHARS = 4000
/** Longest blackboard key. */
export const MAX_KEY_CHARS = 80
/** Most of the blackboard one blackboard_read without a key returns, in characters. */
const READ_ALL_CHARS = 12_000

interface Member {
  spec: MemberSpec
  child: ChildSession
  sent: number
  paused: boolean
  /** Messages held while it (or the swarm) is paused, in order. */
  held: UserMessage[]
  /** Asked to stop (by the user, or as the swarm ends): it takes no more messages. */
  stopping?: boolean
  stopReason?: string
  /** Stopped by the swarm's normal idle wind-down, not by the user, a limit or an error. */
  woundDown?: boolean
  result?: string
  ended?: SubagentResult
  startedAt?: number
  /** Freeze elapsed content between turns or while user-held. */
  idleAt?: number
  pausedAt?: number
  /** Usage seen in this member's message events, for checking price completeness. */
  usage?: Usage
  authoritativeUsage?: Usage
  unknownCost?: boolean
  lastMessage?: string
  currentTools?: Map<string, string>
  eventSequence?: number
  lastAction?: string
  events?: { seq: number; at: number; text: string }[]
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

/** The problem with a roster, or undefined when it can start. */
export function checkRoster(members: MemberSpec[], maxMembers?: number): string | undefined {
  if (!Array.isArray(members) || members.length < 2) return "A swarm needs at least 2 members."
  if (maxMembers !== undefined && members.length > maxMembers)
    return `A swarm may have at most ${maxMembers} members.`
  const seen = new Set<string>()
  for (const m of members) {
    if (!m || typeof m.name !== "string" || !MEMBER_NAME.test(m.name)) {
      return `Member name "${m?.name}" does not fit: start with a letter; letters, digits, - and _ only; up to 32 characters.`
    }
    const key = m.name.toLowerCase()
    if (RESERVED_NAMES.has(key)) return `"${m.name}" is reserved; pick another member name.`
    if (seen.has(key)) return `Two members are called "${m.name}".`
    seen.add(key)
    if (typeof m.brief !== "string" || !m.brief.trim()) return `Member "${m.name}" needs a brief.`
    if (typeof m.role !== "string" || !m.role.trim()) return `Member "${m.name}" needs a role.`
  }
  return undefined
}

/**
 * A swarm (D82): long-lived sub-agents of one spawn group working on one goal, through a shared
 * blackboard and direct messages. It ends once every member is idle (or ended) with no message
 * on its way, when stopped, or when a limit is hit; `done` then settles with the report.
 */
export class Swarm {
  readonly id: string
  readonly goal: string
  readonly limits: SwarmLimits
  readonly board = new Blackboard()
  readonly startedAt = Date.now()
  readonly done: Promise<SwarmReport>
  #state: SwarmState = "running"
  #members = new Map<string, Member>()
  #timeline: TimelineEntry[] = []
  #group: SpawnGroup
  #hooks: SwarmHooks
  #messages = 0
  #pairs = new Map<string, number>()
  /** Member turns ended, and member messages sent, since the last progress. */
  #idleTurns = 0
  #chatter = 0
  #endReason?: string
  #endedAt?: number
  #resolve!: (r: SwarmReport) => void
  #checking = false
  /** The question of a swarm paused for lack of progress, while nobody answered it. */
  #asking: AbortController | undefined
  /** Messages that could not be handed to their member (it was stopping or ended). */
  #dropped = 0
  /** Non-urgent messages to the commander waiting to be delivered together. */
  #digest: { from: string; text: string }[] = []
  #digestTimer: ReturnType<typeof setTimeout> | undefined
  #commanderDigest: { enabled: boolean; maxWaitMs: number }
  #tracksCommanderTurns: boolean
  /** Messages went to the commander and its turn handling them has not ended yet. */
  #awaitingCommander = false
  /** Gives up waiting for that turn (a lost event must not keep the swarm forever). */
  #awaitTimer: ReturnType<typeof setTimeout> | undefined
  #workflows?: MemberWorkflows

  constructor(opts: SwarmOptions) {
    this.id = opts.id
    this.goal = oneLine(opts.goal)
    this.limits = opts.limits
    this.#group = opts.group
    this.#hooks = opts.hooks ?? {}
    this.#commanderDigest = opts.commanderDigest ?? { enabled: true, maxWaitMs: 300_000 }
    this.#tracksCommanderTurns = opts.tracksCommanderTurns ?? false
    this.done = new Promise((resolve) => {
      this.#resolve = resolve
    })
    if (opts.workflows?.limits.enabled) {
      this.#workflows = new MemberWorkflows(
        opts.workflows.runner,
        opts.workflows.limits,
        {
          canStart: (owner) => {
            const m = this.#find(owner)
            return this.live && !!m && !m.stopping && m.child.state !== "ended"
          },
          board: (value) => {
            value = clip(value, MAX_VALUE_CHARS)
            const r = this.board.write("swarm", "workflows", value)
            if (!r.changed) return
            this.#record({ type: "board", swarm: this.id, write: r.write! })
            this.#log({ kind: "board", from: "swarm", key: "workflows", text: value })
          },
          result: (owner, text) => {
            const m = this.#find(owner)
            if (this.live && m && !m.stopping && m.child.state !== "ended") {
              this.#progress(owner)
              this.#deliver("workflow", m, text)
            }
          },
          changed: () => this.#check(),
        },
        opts.workflows.bound,
      )
    }
    const roster = opts.members
    // One prompt for every member: identical prefixes share the provider's cache.
    const systemPrompt = memberSystemPrompt(this.goal, roster, this.limits)
    for (const spec of roster) {
      const child = this.#group.spawn({
        ...opts.spawn,
        role: spec.role,
        title: spec.name,
        prompt: memberPrompt(spec),
        systemPrompt,
        persistent: true,
        ...(this.limits.maxTurnsPerMember ? { maxTurns: this.limits.maxTurnsPerMember } : {}),
        ...(spec.model ? { model: spec.model } : {}),
        extraTools: [...this.#tools(spec.name), ...(this.#workflows?.tools(spec.name) ?? [])],
      })
      const m: Member = { spec, child, sent: 0, paused: false, held: [] }
      this.#members.set(spec.name.toLowerCase(), m)
      void this.#watch(m)
    }
    this.#record({
      type: "start",
      swarm: this.id,
      goal: this.goal,
      members: [...this.#members.values()].map((m) => ({ ...m.spec, sessionId: m.child.id })),
      at: this.startedAt,
    })
    this.#log({
      kind: "start",
      text: `${plural(roster.length, "member")}: ${roster.map((m) => m.name).join(", ")}`,
    })
  }

  get state(): SwarmState {
    return this.#state
  }

  get live(): boolean {
    return this.#state === "running" || this.#state === "paused"
  }

  /** Member names, in roster order. */
  names(): string[] {
    return [...this.#members.values()].map((m) => m.spec.name)
  }

  member(name: string): MemberView | undefined {
    const m = this.#find(name)
    return m && this.#view(m)
  }

  snapshot(): SwarmSnapshot {
    return {
      id: this.id,
      goal: this.goal,
      state: this.#state,
      startedAt: this.startedAt,
      ...(this.#endedAt !== undefined ? { endedAt: this.#endedAt } : {}),
      ...(this.#endReason !== undefined ? { endReason: this.#endReason } : {}),
      members: [...this.#members.values()].map((m) => this.#view(m)),
      board: this.board.entries(),
      timeline: [...this.#timeline],
      messages: this.#messages,
      tokens: this.#group.info().tokens,
    }
  }

  /**
   * Sends `text` to member `to` from the user or the commander. The user's messages are not
   * counted against the limits and count as progress. The commander's count against the
   * swarm's message limit and its exchange limit with that member, like a member's, and are
   * not progress. Returns the problem, or undefined once sent (or held for a paused member).
   */
  tell(from: "user" | "commander", to: string, text: string): string | undefined {
    if (!this.live) return `The swarm has ${this.#state === "ended" ? "ended" : "is ending"}.`
    const m = this.#find(to)
    if (!m) return `No member "${to}"; the members are ${this.names().join(", ")}.`
    if (m.child.state === "ended") return `${m.spec.name} has ended.`
    if (m.stopping) return `${m.spec.name} is stopping; it takes no more messages.`
    const body = oneLine(text) ? text.trim() : ""
    if (!body) return "The message is empty."
    if (from === "commander") {
      if (this.limits.maxMessages !== undefined && this.#messages >= this.limits.maxMessages)
        return `The swarm has sent all ${this.limits.maxMessages} messages it may send; stop it, or let it end.`
      const pair = pairKey("commander", m.spec.name)
      const count = this.#pairs.get(pair) ?? 0
      if (count >= this.limits.maxPairExchanges)
        return `You and ${m.spec.name} have exchanged ${count} messages while it wrote nothing to the blackboard. Stop the swarm, or leave it to the user.`
      this.#pairs.set(pair, count + 1)
      this.#messages++
      this.#chatter++
    } else this.#progress(m.spec.name)
    this.#deliver(from, m, body)
    return undefined
  }

  /**
   * Sends `text` to every member that can still get messages (running, idle, or paused: a
   * paused one gets it on resume). User messages count as progress, not against limits;
   * commander messages count against the limits once per recipient, and are not progress.
   * The timeline and records keep it once, as a message to "all". Returns how many members
   * it went to, or the problem (without sending to any member).
   */
  tellAll(text: string, from: "user" | "commander" = "user"): number | string {
    if (!this.live) return `The swarm has ${this.#state === "ended" ? "ended" : "is ending"}.`
    const body = oneLine(text) ? text.trim() : ""
    if (!body) return "The message is empty."
    const to = [...this.#members.values()].filter((m) => m.child.state !== "ended" && !m.stopping)
    if (!to.length) return "No member can get messages any more: every one has ended or is stopping."
    if (from === "commander") {
      if (this.limits.maxMessages !== undefined && this.#messages + to.length > this.limits.maxMessages)
        return `The swarm has too few messages left to reach all ${to.length} members; stop it, or let it end.`
      for (const m of to) {
        const count = this.#pairs.get(pairKey("commander", m.spec.name)) ?? 0
        if (count >= this.limits.maxPairExchanges)
          return `You and ${m.spec.name} have exchanged ${count} messages while it wrote nothing to the blackboard. Stop the swarm, or leave it to the user.`
      }
      for (const m of to) {
        const pair = pairKey("commander", m.spec.name)
        this.#pairs.set(pair, (this.#pairs.get(pair) ?? 0) + 1)
      }
      this.#messages += to.length
      this.#chatter += to.length
    } else this.#progress()
    this.#record({ type: "message", swarm: this.id, from, to: "all", text: body, at: Date.now() })
    this.#log({ kind: "message", from, to: "all", text: body })
    for (const m of to)
      this.#hand(
        m,
        `(you are ${m.spec.name}) [message from the ${from}, to every member] ${body}`,
        `✉️ ${from} → all: ${body}`,
      )
    return to.length
  }

  /** Holds the messages of one member (or, without a name, of every member) until resumed. */
  pause(name?: string): string | undefined {
    if (!this.live) return "The swarm is not running."
    if (name === undefined) {
      if (this.#state === "paused") return "The swarm is paused already."
      this.#state = "paused"
      this.#log({ kind: "note", text: "paused" })
      return undefined
    }
    const m = this.#find(name)
    if (!m) return `No member "${name}".`
    if (m.child.state === "ended") return `${m.spec.name} has ended.`
    if (m.paused) return `${m.spec.name} is paused already.`
    m.paused = true
    m.pausedAt = Date.now()
    this.#log({ kind: "note", from: m.spec.name, text: `${m.spec.name} paused` })
    return undefined
  }

  /** Delivers what was held for one member (or the whole swarm) and lets it run again. */
  resume(name?: string): string | undefined {
    if (!this.live) return "The swarm is not running."
    if (name === undefined) {
      if (this.#state !== "paused") return "The swarm is not paused."
      this.#state = "running"
      // Resumed another way while the no-progress question was open: it is answered.
      this.#asking?.abort()
      this.#asking = undefined
      this.#progress()
      this.#log({ kind: "note", text: "resumed" })
      for (const m of this.#members.values()) this.#flush(m)
      this.#check()
      return undefined
    }
    const m = this.#find(name)
    if (!m) return `No member "${name}".`
    if (!m.paused) return `${m.spec.name} is not paused.`
    m.paused = false
    m.pausedAt = undefined
    this.#log({ kind: "note", from: m.spec.name, text: `${m.spec.name} resumed` })
    this.#flush(m)
    this.#check()
    return undefined
  }

  /** Stops one member after its running turn (the swarm goes on without it). */
  stopMember(name: string, reason = "stopped by the user"): string | undefined {
    const m = this.#find(name)
    if (!m) return `No member "${name}".`
    if (m.child.state === "ended") return `${m.spec.name} has ended already.`
    if (m.stopping) return `${m.spec.name} is stopping already.`
    m.stopping = true
    m.stopReason = reason
    this.#record({ type: "stop-member", swarm: this.id, member: m.spec.name, reason, at: Date.now() })
    // What was held for it would never reach it.
    this.#dropped += m.held.splice(0).length
    m.child.stop(reason)
    this.#log({ kind: "note", from: m.spec.name, text: `${m.spec.name}: ${reason}` })
    return undefined
  }

  /**
   * Ends the swarm: `now` aborts working members at once; otherwise they finish their running
   * turn first. Resolves with the report.
   */
  stop(reason = "stopped by the user", now = true): Promise<SwarmReport> {
    void this.#end(reason, now)
    return this.done
  }

  // ---- members' tools ----

  #tools(self: string): ToolDefinition[] {
    const swarm = this
    return [
      {
        name: "send_message",
        description:
          'Sends a short message to another member of the swarm, or to "commander" (who started the swarm). It wakes an idle member, or reaches a working one before its next step. Put results on the blackboard instead of in messages; do not send thanks or acknowledgements. Messages to the commander are collected and delivered together unless urgent.',
        parameters: {
          type: "object",
          properties: {
            to: { type: "string", description: 'A member\'s name, or "commander".' },
            text: { type: "string", description: "The message." },
            urgent: {
              type: "boolean",
              description:
                "Only for commander: true when you cannot go on without its answer. Other messages to the commander are collected and delivered together.",
            },
          },
          required: ["to", "text"],
        },
        async execute(p: { to?: unknown; text?: unknown; urgent?: unknown }) {
          const problem = swarm.#send(
            self,
            String(p.to ?? ""),
            typeof p.text === "string" ? p.text : "",
            p.urgent === true,
          )
          return problem ? textResult(problem, true) : textResult(`Sent to ${p.to}.`)
        },
      },
      {
        name: "list_agents",
        description: "Lists the swarm's members with their roles and states, and your messages left.",
        parameters: { type: "object", properties: {} },
        concurrency: "parallel",
        async execute() {
          return textResult(swarm.#listText(self))
        },
      },
      {
        name: "blackboard_read",
        description:
          "Reads the swarm's shared blackboard: one key's value, or without a key every key with its value (long boards are cut; then read keys one by one).",
        parameters: {
          type: "object",
          properties: { key: { type: "string", description: "The key to read; leave out for all." } },
        },
        concurrency: "parallel",
        async execute(p: { key?: unknown }) {
          return swarm.#read(typeof p.key === "string" ? p.key.trim() : "")
        },
      },
      {
        name: "blackboard_write",
        description:
          'Writes a value under a key of the shared blackboard, which every member reads: findings, the plan, drafts, decisions. "append": true adds the text on a new line instead of replacing the value. Every write is logged.',
        parameters: {
          type: "object",
          properties: {
            key: { type: "string", description: 'A short name, e.g. "plan" or "findings/pricing".' },
            value: { type: "string" },
            append: { type: "boolean", description: "Add to the value instead of replacing it." },
          },
          required: ["key", "value"],
        },
        async execute(p: { key?: unknown; value?: unknown; append?: unknown }) {
          return swarm.#write(self, p)
        },
      },
      {
        name: "finish",
        description:
          "Declares your part of the swarm's work done, with a short summary of what you did and where it is (e.g. which blackboard keys). Then end your turn. You may still be woken by messages; calling finish again replaces the summary.",
        parameters: {
          type: "object",
          properties: { result: { type: "string", description: "What you did, in a few sentences." } },
          required: ["result"],
        },
        async execute(p: { result?: unknown }) {
          const result = typeof p.result === "string" ? p.result.trim() : ""
          if (!result) return textResult('"result" must say what you did.', true)
          swarm.#finish(self, result)
          return textResult("Recorded. End your turn now; a message wakes you if anyone needs you again.")
        },
      },
    ]
  }

  #send(from: string, to: string, text: string, urgent = false): string | undefined {
    if (!this.live) return "The swarm is ending; end your turn."
    const sender = this.#find(from)!
    const body = text.trim()
    if (!body) return '"text" is empty.'
    if (body.length > MAX_MESSAGE_CHARS) {
      return `The message is ${body.length} characters long; keep it under ${MAX_MESSAGE_CHARS}, and put long material on the blackboard.`
    }
    const target = to.trim().replace(/^@/, "")
    const toCommander = target.toLowerCase() === "commander"
    const m = toCommander ? undefined : this.#find(target)
    if (!toCommander && !m) {
      return `No member "${target}". The members are ${this.names().join(", ")}; "commander" reaches who started the swarm.`
    }
    if (m === sender) return "That is you."
    if (m?.child.state === "ended") return `${m.spec.name} has ended; it cannot get messages any more.`
    if (m?.stopping) return `${m.spec.name} is stopping; it cannot get messages any more.`
    if (this.limits.maxMessagesPerMember !== undefined && sender.sent >= this.limits.maxMessagesPerMember) {
      return `You have sent all ${this.limits.maxMessagesPerMember} messages a member may send. Put what is left on the blackboard, or call finish.`
    }
    const pair = pairKey(sender.spec.name, m ? m.spec.name : "commander")
    const count = this.#pairs.get(pair) ?? 0
    if (count >= this.limits.maxPairExchanges) {
      return `You and ${m ? m.spec.name : "the commander"} have exchanged ${count} messages while ${m ? "neither" : "you"} wrote to the blackboard. Write your findings or decision to the blackboard (or call finish) instead of messaging further.`
    }
    if (this.limits.maxMessages !== undefined && this.#messages >= this.limits.maxMessages) {
      void this.#end(`the members sent the ${this.limits.maxMessages} messages a swarm may send`, false)
      return "The swarm has reached its message limit and is ending. End your turn."
    }
    this.#pairs.set(pair, count + 1)
    sender.sent++
    this.#messages++
    this.#chatter++
    if (m) this.#deliver(sender.spec.name, m, body)
    else {
      this.#record({
        type: "message",
        swarm: this.id,
        from: sender.spec.name,
        to: "commander",
        text: body,
        at: Date.now(),
      })
      this.#log({ kind: "message", from: sender.spec.name, to: "commander", text: body })
      this.#digestToCommander(sender.spec.name, body, urgent)
    }
    return undefined
  }

  /**
   * Queues a message to the commander for delivery with the others. Urgent (or a disabled digest)
   * flushes at once; otherwise a timer of `maxWaitMs` starts if none is running.
   */
  #digestToCommander(from: string, text: string, urgent: boolean) {
    this.#digest.push({ from, text })
    if (urgent || !this.#commanderDigest.enabled) {
      this.#flushDigest()
      return
    }
    if (!this.#digestTimer) {
      this.#digestTimer = setTimeout(() => this.#flushDigest(), this.#commanderDigest.maxWaitMs)
      this.#digestTimer.unref?.()
    }
  }

  /** Delivers everything collected for the commander, oldest first. */
  #flushDigest() {
    if (this.#digestTimer) {
      clearTimeout(this.#digestTimer)
      this.#digestTimer = undefined
    }
    if (!this.#digest.length) return
    const messages = this.#digest.splice(0)
    // A throwing hook (notably from the digest timer) must not escape and stop the swarm.
    try {
      this.#hooks.toCommander?.(messages)
    } catch {
      // Delivery is best effort; the messages are recorded in the session.
      return
    }
    if (this.#tracksCommanderTurns && this.live) {
      this.#awaitingCommander = true
      if (this.#awaitTimer) clearTimeout(this.#awaitTimer)
      this.#awaitTimer = setTimeout(() => this.commanderTurnEnded(), this.#commanderDigest.maxWaitMs)
      this.#awaitTimer.unref?.()
    }
  }

  /**
   * The commander (the session that started the swarm) ended a turn. If it was handling
   * messages from members, the swarm may end now when everything is quiet and nothing came back.
   */
  commanderTurnEnded() {
    if (!this.#awaitingCommander) return
    this.#awaitingCommander = false
    if (this.#awaitTimer) clearTimeout(this.#awaitTimer)
    this.#awaitTimer = undefined
    this.#check()
  }

  #deliver(from: string, m: Member, text: string) {
    const at = Date.now()
    this.#record({ type: "message", swarm: this.id, from, to: m.spec.name, text, at })
    this.#log({ kind: "message", from, to: m.spec.name, text })
    const who = from === "user" ? "the user" : from === "commander" ? "the commander" : from
    // The identity is repeated on every wake-up: after a compaction the first message may be gone.
    this.#hand(m, `(you are ${m.spec.name}) [message from ${who}] ${text}`, `✉️ ${from}: ${text}`)
  }

  /** Hands a message to a member, or holds it while the member (or the swarm) is paused. */
  #hand(m: Member, text: string, display: string) {
    const msg: UserMessage = {
      role: "user",
      content: [{ type: "text", text }],
      display: { text: clip(oneLine(display), 200), origin: "swarm" },
    }
    if (m.paused || this.#state === "paused") m.held.push(msg)
    else this.#send$(m, msg)
  }

  #send$(m: Member, msg: UserMessage) {
    if (m.child.send(msg)) return
    // It ended (or began stopping) after the message was checked: say so, and count it.
    this.#dropped++
    this.#log({ kind: "note", text: `a message to ${m.spec.name} was not delivered: it has stopped` })
  }

  #flush(m: Member) {
    if (m.paused || this.#state === "paused") return
    for (const msg of m.held.splice(0)) this.#send$(m, msg)
  }

  #read(key: string) {
    if (key) {
      const e = this.board.get(key)
      if (!e) {
        const keys = this.board.keys()
        return textResult(
          `No key "${key}" on the blackboard. ${keys.length ? `Keys: ${keys.join(", ")}.` : "It is empty."}`,
        )
      }
      return textResult(`${e.key} (by ${e.by}, ${plural(e.writes, "write")}):\n${e.value}`)
    }
    const entries = this.board.entries()
    if (!entries.length) return textResult("The blackboard is empty.")
    let out = ""
    const cut: string[] = []
    for (const e of entries) {
      const block = `## ${e.key} (by ${e.by}, ${plural(e.writes, "write")})\n${e.value}\n\n`
      if (out.length + block.length > READ_ALL_CHARS) cut.push(e.key)
      else out += block
    }
    if (cut.length) out += `Not shown (read them by key): ${cut.join(", ")}`
    return textResult(out.trim())
  }

  #write(self: string, p: { key?: unknown; value?: unknown; append?: unknown }) {
    if (!this.live) return textResult("The swarm is ending; end your turn.", true)
    const key = typeof p.key === "string" ? p.key.trim() : ""
    if (!key || key.length > MAX_KEY_CHARS || /[\r\n]/.test(key)) {
      return textResult(`"key" must be one line of 1 to ${MAX_KEY_CHARS} characters.`, true)
    }
    if (key === "workflows" && this.#workflows)
      return textResult('"workflows" is maintained by the swarm; use another key for your notes.', true)
    if (typeof p.value !== "string") return textResult('"value" must be text.', true)
    let r: ReturnType<Blackboard["write"]>
    try {
      r = this.board.write(self, key, p.value, { append: p.append === true })
    } catch (err) {
      return textResult(err instanceof Error ? err.message : String(err), true)
    }
    if (!r.changed) return textResult(`"${key}" already holds that; nothing changed.`)
    this.#record({ type: "board", swarm: this.id, write: r.write! })
    this.#log({ kind: "board", from: self, key, text: p.value })
    this.#progress(self)
    return textResult(`Wrote "${key}" (${r.entry.value.length} characters).`)
  }

  #finish(self: string, result: string) {
    const m = this.#find(self)!
    m.result = result
    this.#record({ type: "finish", swarm: this.id, member: m.spec.name, result, at: Date.now() })
    this.#log({ kind: "finish", from: m.spec.name, text: result })
    this.#progress(self)
  }

  #listText(self: string): string {
    const lines = [...this.#members.values()].map((m) => {
      const v = this.#view(m)
      const you = m.spec.name === self ? " (you)" : ""
      return `- ${v.name}${you}: ${v.role} · ${v.status}${v.result ? " · finished" : ""}`
    })
    const me = this.#find(self)!
    return [
      ...lines,
      '- commander: started the swarm; reach it with send_message(to: "commander")',
      "",
      ...messagesLeft(this.limits, me.sent, this.#messages),
    ].join("\n")
  }

  // ---- progress, termination ----

  /** Something moved the work on: the round counters start again. */
  #progress(member?: string) {
    this.#idleTurns = 0
    this.#chatter = 0
    if (member) {
      for (const k of [...this.#pairs.keys()]) if (k.split("\n").includes(member)) this.#pairs.delete(k)
    } else this.#pairs.clear()
  }

  async #watch(m: Member) {
    try {
      for await (const e of m.child.events) {
        // The stream includes descendants: they must not count as the member's own work.
        if (e.sessionId === m.child.id) {
          let action: string | undefined
          if (e.type === "turn.start") action = "Started turn"
          if (e.type === "turn.end") action = "Finished turn"
          if (e.type === "message.end") action = "Replied"
          if (e.type === "tool.execute.start") {
            m.currentTools ??= new Map()
            m.currentTools.set(e.data.toolCallId, e.data.name)
            action = `Started ${e.data.name}`
          }
          if (e.type === "tool.execute.end") {
            m.currentTools?.delete(e.data.toolCallId)
            action = `${e.data.result.isError ? "Failed" : "Finished"} ${e.data.name}`
          }
          if (action) {
            m.lastAction = action
            m.events ??= []
            m.eventSequence = (m.eventSequence ?? 0) + 1
            m.events.push({ seq: m.eventSequence, at: e.ts, text: action })
            if (m.events.length > 40) m.events.shift()
          }
          if (e.type === "turn.start") {
            m.startedAt ??= e.ts
            m.idleAt = undefined
          }
          if (e.type === "turn.end") m.idleAt = e.ts
          if (e.type === "message.end") {
            m.lastMessage = e.data.message.content
              .flatMap((b) => (b.type === "text" ? [b.text] : []))
              .join("\n")
            const usage = e.data.message.usage
            if (usage?.cost === undefined) m.unknownCost = true
            if (usage) {
              const sum = m.usage ? addUsage(m.usage, usage) : { ...usage }
              if (m.usage && (m.usage.cost === undefined || usage.cost === undefined)) delete sum.cost
              m.usage = sum
            }
          }
          // Consultations can add usage without message.end. Refresh outside view reads.
          if (e.type === "message.end" || e.type === "budget.update" || e.type === "turn.end") {
            try {
              const usage = this.#hooks.ownUsage?.(m.child.id)
              if (usage) m.authoritativeUsage = { ...usage }
            } catch {
              // Older hosts and closed sessions may have no listing; observed usage still works.
            }
          }
          if (e.type === "turn.end") this.#turnEnded()
        }
        this.#hooks.changed?.()
        this.#check()
      }
    } catch {
      // The events of a member are best effort; its result still comes.
    }
    m.ended = await m.child.result()
    m.currentTools?.clear()
    const r = m.ended
    if (this.live) {
      const why =
        r.status === "error"
          ? `failed: ${r.error}`
          : r.status === "aborted"
            ? `stopped: ${r.error ?? "aborted"}`
            : (r.note ?? "ended")
      this.#log({ kind: "note", from: m.spec.name, text: `${m.spec.name} ${why}` })
    }
    this.#hooks.changed?.()
    this.#check()
  }

  #turnEnded() {
    this.#idleTurns++
    const live = [...this.#members.values()].filter((m) => m.child.state !== "ended").length || 1
    if (this.#state !== "running" || this.#chatter === 0) return
    if (this.#idleTurns < this.limits.noProgressRounds * live) return
    this.#state = "paused"
    // The user's question shows the members' collected messages first.
    this.#flushDigest()
    const question = `The swarm "${clip(this.goal, 60)}" went ${plural(this.limits.noProgressRounds, "round")} with messages but no blackboard change or finished part. Keep it going?`
    this.#log({ kind: "note", text: `paused: ${this.limits.noProgressRounds} rounds without progress` })
    const ask = this.#hooks.askStuck
    // Until it is answered the swarm waits, even with nothing on its way (see #check).
    const asking = new AbortController()
    this.#asking = asking
    void (async () => {
      const answer = ask ? await ask(question, asking.signal).catch(() => undefined) : undefined
      if (this.#asking === asking) this.#asking = undefined
      if (this.#state !== "paused" || asking.signal.aborted) return
      if (answer === "continue") this.resume()
      else void this.#end(`no progress in ${plural(this.limits.noProgressRounds, "round")}`, false)
    })()
  }

  /**
   * Whether something is on its way to a member: a message held for it, one its model has not
   * seen yet, a notice it waits for, or one of its pending/running workflows.
   */
  #inFlight(m: Member): boolean {
    if (m.child.state === "ended") return false
    return m.held.length > 0 || m.child.pendingNotices > 0 || !!this.#workflows?.runningFor(m.spec.name)
  }

  #check() {
    // A swarm paused for lack of progress waits for the answer.
    if (!this.live || this.#checking || this.#asking) return
    const all = [...this.#members.values()]
    if (all.every((m) => m.child.state === "ended")) {
      void this.#end("every member ended", false)
      return
    }
    if (all.every((m) => (m.child.state === "idle" || m.child.state === "ended") && !this.#inFlight(m))) {
      // Messages collected for the commander are not in flight to a member, but the commander
      // gets its chance to answer them before the swarm ends: hand them over now, and (when the
      // host reports commander turns) wait for the turn that handles them.
      this.#flushDigest()
      if (this.#awaitingCommander) return
      this.#checking = true
      // Once more after anything that is already on its way (a state event, a send).
      setTimeout(() => {
        this.#checking = false
        if (!this.live || this.#asking || this.#awaitingCommander) return
        const quiet = all.every(
          (m) => (m.child.state === "idle" || m.child.state === "ended") && !this.#inFlight(m),
        )
        if (quiet) void this.#end("every member is idle and no message is on its way", false, true)
      }, 0)
    }
  }

  /** `windDown`: the normal idle end, whose members finished rather than being stopped. */
  async #end(reason: string, now: boolean, windDown = false) {
    if (!this.live) return
    // Nothing collected for the commander is lost, and it arrives before the final report.
    this.#flushDigest()
    this.#awaitingCommander = false
    if (this.#awaitTimer) clearTimeout(this.#awaitTimer)
    this.#awaitTimer = undefined
    this.#state = "ending"
    this.#endReason = reason
    this.#asking?.abort()
    this.#asking = undefined
    this.#log({ kind: "note", text: `ending: ${reason}` })
    let undelivered = this.#dropped
    for (const m of this.#members.values()) {
      if (windDown && !m.stopping && m.child.state !== "ended") m.woundDown = true
      m.stopping = true
      undelivered += m.held.splice(0).length
      if (now) m.child.abort(reason)
      else m.child.stop(reason)
    }
    await this.#workflows?.stop()
    const results = await Promise.all([...this.#members.values()].map((m) => m.child.result()))
    this.#group.end(reason)
    const info = await this.#group.ended()
    // A tree limit that ended the group outranks the idle wind-down.
    if (info.exceeded) for (const m of this.#members.values()) m.woundDown = undefined
    this.#state = "ended"
    this.#endedAt = Date.now()
    const members = [...this.#members.values()]
    const report: SwarmReport = {
      id: this.id,
      goal: this.goal,
      reason: info.exceeded ? (info.endReason ?? reason) : reason,
      members: members.map((m, i) => {
        const r = results[i]!
        m.ended = r
        undelivered += r.undelivered?.length ?? 0
        return {
          ...this.#metrics(m),
          messagesSent: m.sent,
          ...(m.lastAction !== undefined ? { lastAction: m.lastAction } : {}),
          ...(m.events ? { events: m.events.map((e) => ({ ...e })) } : {}),
          name: m.spec.name,
          role: m.spec.role,
          status: r.status,
          ...(m.result !== undefined ? { result: m.result } : {}),
          text: r.text,
          turns: r.turns ?? m.child.turns,
          ...(r.error !== undefined ? { error: r.error } : {}),
          ...(r.note !== undefined ? { note: r.note } : {}),
          ...(m.woundDown && r.status === "done" && r.error === undefined ? { woundDown: true } : {}),
        }
      }),
      board: this.board.entries(),
      messages: this.#messages,
      tokens: info.tokens,
      durationMs: this.#endedAt - this.startedAt,
      undelivered,
    }
    this.#endReason = report.reason
    const text = reportText(report)
    this.#log({ kind: "end", text: report.reason })
    this.#record({
      type: "end",
      swarm: this.id,
      reason: report.reason,
      at: this.#endedAt,
      report: text,
      members: report.members,
      tokens: report.tokens,
      messages: report.messages,
    })
    this.#hooks.changed?.()
    this.#resolve(report)
  }

  // ---- helpers ----

  #find(name: string): Member | undefined {
    return this.#members.get(name.trim().replace(/^@/, "").toLowerCase())
  }

  #metrics(m: Member): MemberMetrics {
    const reported = m.ended?.usage ?? m.authoritativeUsage ?? m.usage
    const usage = reported ? { ...reported } : undefined
    // Host totals may sum priced replies and unpriced consultations. A price is complete
    // only when every token component matches the fully observed messages (or known zero).
    if (usage && (m.unknownCost || !sameTokens(usage, m.usage))) delete usage.cost
    const until = m.idleAt ?? m.pausedAt ?? Date.now()
    const durationMs =
      m.ended?.durationMs ?? (m.startedAt === undefined ? undefined : Math.max(0, until - m.startedAt))
    return {
      sessionId: m.child.id,
      ...(m.child.model ? { model: `${m.child.model.provider}/${m.child.model.model}` } : {}),
      ...(m.stopReason !== undefined ? { stopReason: m.stopReason } : {}),
      ...(m.startedAt !== undefined ? { startedAt: m.startedAt } : {}),
      ...(usage ? { usage, tokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite } : {}),
      ...(usage?.cost !== undefined ? { cost: usage.cost } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(m.ended?.error !== undefined ? { error: m.ended.error } : {}),
    }
  }

  #view(m: Member): MemberView {
    const status =
      m.child.state !== "ended" && (m.paused || (this.#state === "paused" && m.child.state === "idle"))
        ? "paused"
        : m.child.state
    const note = m.ended ? (m.ended.error ?? m.ended.note) : undefined
    const lastMessage = m.ended?.text ?? m.lastMessage
    return {
      ...this.#metrics(m),
      name: m.spec.name,
      role: m.spec.role,
      brief: m.spec.brief,
      ...(m.ended ? { outcome: m.ended.status } : {}),
      ...(lastMessage !== undefined ? { lastMessage } : {}),
      ...(m.currentTools?.size
        ? { currentTools: [...m.currentTools].map(([id, name]) => ({ id, name })) }
        : {}),
      ...(m.lastAction !== undefined ? { lastAction: m.lastAction } : {}),
      ...(m.events ? { events: m.events.map((e) => ({ ...e })) } : {}),
      status,
      turns: m.child.turns,
      messagesSent: m.sent,
      ...(m.result !== undefined ? { result: m.result } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(m.woundDown && m.ended?.status === "done" && m.ended.error === undefined
        ? { woundDown: true }
        : {}),
    }
  }

  #log(e: Omit<TimelineEntry, "seq" | "at">) {
    this.#timeline.push({ seq: this.#timeline.length + 1, at: Date.now(), ...e })
    this.#hooks.changed?.()
  }

  #record(rec: SwarmRecord) {
    try {
      this.#hooks.record?.(rec)
    } catch {
      // Keeping records is best effort; the swarm goes on.
    }
  }
}

const sameTokens = (a: Usage, b: Usage | undefined) =>
  a.input === (b?.input ?? 0) &&
  a.output === (b?.output ?? 0) &&
  a.cacheRead === (b?.cacheRead ?? 0) &&
  a.cacheWrite === (b?.cacheWrite ?? 0)

const pairKey = (a: string, b: string) => [a, b].sort().join("\n")

function memberSystemPrompt(goal: string, roster: MemberSpec[], limits: SwarmLimits): string {
  const members = roster.map((m) => `- ${m.name} (${m.role}): ${oneLine(m.brief)}`).join("\n")
  return [
    `You are a member of a swarm: long-lived agents working together on one goal. The swarm's goal: ${goal}`,
    `The members:\n${members}`,
    [
      "How the swarm works:",
      "- Your first message tells you which member you are. The blackboard is the swarm's shared memory. Put plans, findings, drafts and decisions there (blackboard_write) and read what the others wrote (blackboard_read) before you start and when woken. Prefer it over long messages.",
      '- send_message(to, text) reaches one member, or "commander" (who started the swarm) for questions only it can answer. Messages to commander are collected and delivered together; set urgent: true only when you cannot continue without its answer. Keep messages short and actionable; never send thanks, greetings or acknowledgements.',
      '- After each turn you go idle; a message wakes you. Messages reach you as "[message from <name>] ...". Never wait for others inside a turn (no sleep commands, no re-reading the blackboard in a loop): when you need the work of someone else, end your turn; their message wakes you.',
      "- When your part is done, call finish(result) with a short summary, then end your turn.",
      `- The swarm ends once every member is idle and no message is on its way.${limitText(limits)}`,
    ].join("\n"),
  ].join("\n\n")
}

function memberPrompt(self: MemberSpec): string {
  return `You are ${self.name}, the ${self.role}.\n\nYour part: ${self.brief.trim()}\n\nStart now: read the blackboard, do your part, write results to the blackboard, and message the members who need to act on them.`
}

/** The report the commander gets when a swarm ends. */
export function reportText(r: SwarmReport): string {
  const spent = spendText(swarmSpend(r.members))
  const lines = [
    `Swarm ${r.id} ended: ${r.reason}.`,
    ...(spent ? [`Spent: ${spent} (members only; your own turns are not counted).`] : []),
    `Goal: ${r.goal}`,
    `${plural(r.members.length, "member")}, ${plural(r.messages, "message")}, ${r.tokens} tokens, ${Math.round(r.durationMs / 1000)}s.${r.undelivered ? ` ${plural(r.undelivered, "message")} never reached its member.` : ""}`,
    "",
    "Members:",
  ]
  for (const m of r.members) {
    const state = m.status === "done" ? (m.result !== undefined ? "finished" : "done") : m.status
    lines.push(
      `- ${m.name} (${m.role}) · ${state} · ${plural(m.turns, "turn")}${m.error ? ` · ${m.error}` : ""}`,
    )
    const said = m.result ?? m.text
    if (said.trim()) lines.push(indent(clip(said.trim(), 1500)))
  }
  lines.push("", "Blackboard:")
  if (!r.board.length) lines.push("(empty)")
  let room = 12_000
  for (const e of r.board) {
    const body = e.value.length > room ? `${e.value.slice(0, Math.max(0, room))}… (cut)` : e.value
    room -= body.length
    lines.push(`## ${e.key} (by ${e.by})`, body)
    if (room <= 0) {
      lines.push("(the rest of the blackboard is cut; /swarm view shows it)")
      break
    }
  }
  return lines.join("\n")
}

const indent = (s: string) =>
  s
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n")

/** Swarms of a session, read back from its records (oldest first). */
export function swarmsFromRecords(records: readonly unknown[]): SwarmSnapshot[] {
  const out = new Map<string, SwarmSnapshot & { writes: BoardWrite[] }>()
  for (const raw of records) {
    const rec = raw as SwarmRecord
    if (!rec || typeof rec !== "object" || typeof rec.swarm !== "string") continue
    if (rec.type === "start") {
      const members = rec.members ?? []
      out.set(rec.swarm, {
        id: rec.swarm,
        goal: rec.goal,
        state: "ended",
        startedAt: rec.at,
        members: members.map((m) => ({
          name: m.name,
          role: m.role,
          brief: m.brief,
          ...(m.sessionId !== undefined ? { sessionId: m.sessionId } : {}),
          status: "ended",
          turns: 0,
          messagesSent: 0,
        })),
        board: [],
        timeline: [
          {
            seq: 1,
            at: rec.at,
            kind: "start",
            text: `${plural(members.length, "member")}: ${members.map((m) => m.name).join(", ")}`,
          },
        ],
        messages: 0,
        writes: [],
      })
      continue
    }
    const s = out.get(rec.swarm)
    if (!s) continue
    const push = (e: Omit<TimelineEntry, "seq">) => s.timeline.push({ seq: s.timeline.length + 1, ...e })
    if (rec.type === "board") {
      s.writes.push(rec.write)
      push({ at: rec.write.at, kind: "board", from: rec.write.by, key: rec.write.key, text: rec.write.value })
    } else if (rec.type === "message") {
      const m = s.members.find((x) => x.name === rec.from)
      if (m) m.messagesSent++
      if (m || rec.from === "commander") s.messages++
      push({ at: rec.at, kind: "message", from: rec.from, to: rec.to, text: rec.text })
    } else if (rec.type === "finish") {
      const m = s.members.find((x) => x.name === rec.member)
      if (m) m.result = rec.result
      push({ at: rec.at, kind: "finish", from: rec.member, text: rec.result })
    } else if (rec.type === "stop-member") {
      const m = s.members.find((x) => x.name === rec.member)
      if (m) m.stopReason = rec.reason
      push({ at: rec.at, kind: "note", from: rec.member, text: `${rec.member}: ${rec.reason}` })
    } else if (rec.type === "end") {
      s.endReason = rec.reason
      s.endedAt = rec.at
      if (rec.tokens !== undefined) s.tokens = rec.tokens
      if (rec.messages !== undefined) s.messages = rec.messages
      for (const report of rec.members ?? []) {
        const m = s.members.find((member) => member.name === report.name)
        if (!m) continue
        const { name: _name, role: _role, status, text, messagesSent, ...totals } = report
        Object.assign(m, totals, {
          status: "ended",
          outcome: status,
          lastMessage: text,
          messagesSent: messagesSent ?? m.messagesSent,
          ...(report.error !== undefined ? { note: report.error } : {}),
        })
      }
      push({ at: rec.at, kind: "end", text: rec.reason })
    }
  }
  return [...out.values()].map(({ writes, ...s }) => {
    const board = Blackboard.replay(writes).entries()
    // A swarm whose session stopped before it ended did not finish.
    return {
      ...s,
      board,
      ...(s.endReason === undefined ? { endReason: "the session ended before the swarm did" } : {}),
    }
  })
}

/** The member's remaining message allowance, when the swarm has one. */
function messagesLeft(limits: SwarmLimits, sent: number, total: number): string[] {
  const own =
    limits.maxMessagesPerMember !== undefined ? Math.max(0, limits.maxMessagesPerMember - sent) : undefined
  const all = limits.maxMessages !== undefined ? Math.max(0, limits.maxMessages - total) : undefined
  if (own === undefined && all === undefined) return []
  if (all === undefined) return [`Messages you may still send: ${own}.`]
  if (own === undefined) return [`Messages the swarm may still send: ${all}.`]
  return [`Messages you may still send: ${own} (the swarm: ${all}).`]
}

/** The count limits a member works under, as a sentence for its system prompt (empty when none). */
function limitText(limits: SwarmLimits): string {
  const parts = [
    limits.maxMessagesPerMember !== undefined ? `${limits.maxMessagesPerMember} messages per member` : "",
    limits.maxTurnsPerMember !== undefined ? `${limits.maxTurnsPerMember} turns per member` : "",
    limits.maxMessages !== undefined ? `${limits.maxMessages} messages in all` : "",
  ].filter(Boolean)
  return parts.length ? ` Limits: ${parts.join(", ")}.` : ""
}
