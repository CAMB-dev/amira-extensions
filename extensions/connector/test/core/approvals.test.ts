import { describe, expect, test } from "bun:test"
import { createFakeAdapter, type FakeAdapterOptions } from "../../src/adapters/fake/index.ts"
import { Approvals, type PendingApproval } from "../../src/core/approvals.ts"
import { ConnectorGate } from "../../src/core/gate.ts"
import type { Card, Exposure, MessageRef } from "../../src/core/types.ts"
import { memoryConfigSource } from "../../src/store/config.ts"
import { FakeSession } from "../helpers/fake-backend.ts"
import { FakeClock, flush } from "../helpers/fake-clock.ts"
import { ALICE, BOB, OWNER, testConfig } from "../helpers/fixtures.ts"

const THREAD = "fake:ws:g:root"
const OTHER = "fake:ws:g:other"

function setup(opts: FakeAdapterOptions = {}, exposure: Exposure = "summary") {
  const clock = new FakeClock()
  const fake = createFakeAdapter({ now: () => clock.now(), ...opts })
  const config = memoryConfigSource(testConfig())
  const gate = new ConnectorGate({ config, clock, startedAt: clock.now() })
  const changes: PendingApproval[] = []
  const approvals = new Approvals({
    adapter: fake,
    gate,
    clock,
    timeoutMinutes: () => 30,
    exposureFor: () => exposure,
    onChange: (a) => changes.push(a),
  })
  const session = new FakeSession(THREAD, "s_1", { cwd: "/w" })
  return { clock, fake, approvals, session, changes }
}

async function ask(s: ReturnType<typeof setup>, data: Record<string, unknown>) {
  await s.approvals.onRequest(THREAD, s.session, data, {
    cwd: "/w",
    post: { replyTo: "in_1", inThread: true },
  })
  const card = s.fake.sent.at(-1)!
  const pending = s.approvals.list().at(-1)
  return { card, id: pending?.id ?? "", msg: card.msg as MessageRef }
}

const approvalReq = (requestId = "r1", extra: Record<string, unknown> = {}) => ({
  requestId,
  kind: "confirm",
  title: "Allow bash?",
  message: 'Runs a shell command.\n"Don\'t ask again" covers bash for this reason, this session.',
  preview: [{ kind: "code", text: "rm -rf build && echo ghp_abcdefghijklmnopqrstuvwxyz0123" }],
  always: true,
  other: true,
  source: "approval",
  ...extra,
})

describe("approval cards", () => {
  test("a separate card with three buttons carrying only the short id", async () => {
    const s = setup()
    const { card, id } = await ask(s, approvalReq())
    expect(id).toMatch(/^[a-z2-7]{8}$/)
    const c = card.content as Card
    expect(c.title).toBe("Allow bash?")
    expect(c.tone).toBe("warn")
    expect(c.actions?.map((b) => [b.id, b.value])).toEqual([
      ["approve", id],
      ["always", id],
      ["deny", id],
    ])
    expect(c.fallbackText).toBe(`Allow bash? Reply \`yes ${id}\`, \`always ${id}\` or \`no ${id}\`.`)
    const text = JSON.stringify(c)
    expect(text).toContain("rm -rf build")
    expect(text).not.toContain("ghp_abc")
    expect(text).toContain(`request ${id}`)
    expect(text).toContain("valid for 30 minutes")
    expect(card.opts).toEqual({ replyTo: "in_1", inThread: true })
    expect(s.approvals.get(id)?.tool).toBe("bash")
  })

  test("link-only hides the arguments", async () => {
    const s = setup({}, "link-only")
    const { card } = await ask(s, approvalReq())
    const text = JSON.stringify(card.content)
    expect(text).not.toContain("rm -rf")
    expect(text).not.toContain("Don't ask again")
    expect(text).toContain("Details are on the local machine.")
  })

  test("previews are cut to 1500 characters", async () => {
    const s = setup()
    const { card } = await ask(s, approvalReq("r1", { preview: [{ kind: "code", text: "a".repeat(5000) }] }))
    const code = (card.content as Card).body.find((b) => b.type === "code") as { text: string }
    expect(code.text.length).toBeLessThanOrEqual(1500)
  })
})

describe("clicks", () => {
  test("approve: ui.respond true, answered card without buttons, toast", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    const reply = s.approvals.handleAction(s.fake.click(msg, OWNER, "approve", id))
    expect(reply.toast).toEqual({ text: "Approved", tone: "success" })
    expect(reply.card?.actions).toBeUndefined()
    expect(JSON.stringify(reply.card)).toContain("Allowed once by Owner")
    await flush()
    expect(s.session.calls).toEqual([{ op: "respond", requestId: "r1", value: true }])
    expect(s.approvals.pendingCount()).toBe(0)
    expect(s.changes.map((c) => c.state)).toEqual(["pending", "answering", "answered"])
  })

  test("always and deny values", async () => {
    for (const [action, value] of [
      ["always", "always"],
      ["deny", false],
    ] as const) {
      const s = setup()
      const { id, msg } = await ask(s, approvalReq())
      s.approvals.handleAction(s.fake.click(msg, OWNER, action, id))
      await flush()
      expect(s.session.calls[0]).toEqual({ op: "respond", requestId: "r1", value })
    }
  })

  test("non-approvers are refused on every click, the card stays", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    for (const who of [ALICE, BOB]) {
      const r = s.approvals.handleAction(s.fake.click(msg, who, "approve", id))
      expect(r.toast?.text).toBe("Only approvers can approve this.")
      expect(r.card).toBeUndefined()
    }
    expect(s.session.calls).toHaveLength(0)
    expect(s.approvals.handleAction(s.fake.click(msg, OWNER, "approve", id)).toast?.text).toBe("Approved")
  })

  test("an id from another thread is refused", async () => {
    const s = setup()
    const { id } = await ask(s, approvalReq())
    const r = s.approvals.handleAction(s.fake.click({ thread: OTHER, id: "om_x" }, OWNER, "approve", id))
    expect(r.toast?.text).toBe("This request belongs to another thread.")
    expect(s.session.calls).toHaveLength(0)
  })

  test("first answer wins; a second click says who handled it", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    s.approvals.handleAction(s.fake.click(msg, OWNER, "approve", id))
    const second = s.approvals.handleAction(s.fake.click(msg, OWNER, "deny", id))
    expect(second.toast?.text).toBe("Already handled by Owner.")
    await flush()
    expect(s.session.calls).toHaveLength(1)
  })

  test("unknown ids and wrong buttons", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    expect(s.approvals.handleAction(s.fake.click(msg, OWNER, "approve", "zzzzzzzz")).toast?.text).toBe(
      "This request is no longer valid.",
    )
    expect(s.approvals.handleAction(s.fake.click(msg, OWNER, "opt:0", id)).toast?.text).toContain(
      "does not answer",
    )
    expect(s.approvals.pendingCount()).toBe(1)
  })

  test("a failed delivery (gone in the child) marks the card invalid", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    s.session.goneRequests.add("r1")
    s.approvals.handleAction(s.fake.click(msg, OWNER, "approve", id))
    await flush()
    expect(s.approvals.get(id)?.state).toBe("expired")
    expect(s.fake.textOf(s.fake.messages.get(msg.id)!)).toContain("no longer valid")
  })
})

describe("closing without a click", () => {
  test("30 minutes without an answer denies, without interrupting", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    await s.clock.advance(30 * 60_000 - 1)
    expect(s.session.calls).toHaveLength(0)
    await s.clock.advance(1)
    expect(s.session.calls).toEqual([{ op: "respond", requestId: "r1", value: false }])
    expect(s.approvals.get(id)?.state).toBe("expired")
    expect(s.fake.textOf(s.fake.messages.get(msg.id)!)).toContain("No one answered in 30 minutes; denied.")
    expect(s.approvals.handleAction(s.fake.click(msg, OWNER, "approve", id)).toast?.text).toBe(
      "This request is no longer valid.",
    )
  })

  test("ui.resolved (e.g. turn aborted) cancels the open card", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    await s.approvals.onResolved("r1")
    expect(s.approvals.get(id)?.state).toBe("cancelled")
    expect(s.fake.textOf(s.fake.messages.get(msg.id)!)).toContain("Cancelled.")
    await s.clock.advance(31 * 60_000)
    expect(s.session.calls).toHaveLength(0) // no timeout after cancel
  })

  test("our own answer's ui.resolved does not cancel it", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    s.approvals.handleAction(s.fake.click(msg, OWNER, "approve", id))
    await s.approvals.onResolved("r1")
    await flush()
    expect(s.approvals.get(id)?.state).toBe("answered")
  })

  test("the session ending voids its requests", async () => {
    const s = setup()
    const { id } = await ask(s, approvalReq())
    await s.approvals.cancelThread(THREAD)
    expect(s.approvals.get(id)?.state).toBe("cancelled")
  })
})

describe("text answers", () => {
  test("yes/always/no <id> follow the same checks", async () => {
    const s = setup()
    const { id, msg } = await ask(s, approvalReq())
    expect(await s.approvals.handleText(OTHER, OWNER, "yes", id)).toBe(
      "This request belongs to another thread.",
    )
    expect(await s.approvals.handleText(THREAD, ALICE, "yes", id)).toBe("Only approvers can approve this.")
    expect(await s.approvals.handleText(THREAD, OWNER, "always", id)).toStartWith(
      "Allowed for this session by Owner",
    )
    expect(await s.approvals.handleText(THREAD, OWNER, "no", id)).toBe("Already handled by Owner.")
    await flush()
    expect(s.session.calls).toEqual([{ op: "respond", requestId: "r1", value: "always" }])
    expect(s.fake.textOf(s.fake.messages.get(msg.id)!)).toContain("Allowed for this session")
  })

  test("without buttons the card is text with the reply instructions", async () => {
    const s = setup({ capabilities: { buttons: false, cards: false } })
    const { card, id } = await ask(s, approvalReq())
    expect(typeof card.content).toBe("string")
    expect(card.content as string).toContain(`yes ${id}`)
  })
})

describe("other questions", () => {
  test("confirm: yes/no buttons, allowlisted people may answer", async () => {
    const s = setup()
    const { card, id, msg } = await ask(s, {
      requestId: "q1",
      kind: "confirm",
      title: "Deploy?",
      message: "to prod",
    })
    expect((card.content as Card).actions?.map((b) => b.id)).toEqual(["yes", "no"])
    expect(s.approvals.handleAction(s.fake.click(msg, BOB, "yes", id)).toast?.text).toBe(
      "You are not allowed to answer this.",
    )
    s.approvals.handleAction(s.fake.click(msg, ALICE, "no", id))
    await flush()
    expect(s.session.calls).toEqual([{ op: "respond", requestId: "q1", value: false }])
  })

  test("select: one button per option, answered with the option", async () => {
    const s = setup()
    const { card, id, msg } = await ask(s, {
      requestId: "q2",
      kind: "select",
      title: "Pick",
      options: ["red", "green"],
    })
    expect((card.content as Card).actions?.map((b) => [b.id, b.label])).toEqual([
      ["opt:0", "red"],
      ["opt:1", "green"],
    ])
    s.approvals.handleAction(s.fake.click(msg, OWNER, "opt:1", id))
    await flush()
    expect(s.session.calls).toEqual([{ op: "respond", requestId: "q2", value: "green" }])
  })

  test("select with more than 6 options is answered by number", async () => {
    const s = setup()
    const options = ["a", "b", "c", "d", "e", "f", "g"]
    const { card } = await ask(s, { requestId: "q3", kind: "select", title: "Pick", options })
    expect((card.content as Card).actions).toBeUndefined()
    expect(s.approvals.awaitingText(THREAD)).toBe(true)
    expect(await s.approvals.takeInput(THREAD, ALICE, "9")).toBe(true) // asks again
    expect(s.fake.textOf(s.fake.sent.at(-1)!)).toContain("number from 1 to 7")
    expect(await s.approvals.takeInput(THREAD, BOB, "2")).toBe(false)
    expect(await s.approvals.takeInput(THREAD, ALICE, "7")).toBe(true)
    await flush()
    expect(s.session.calls).toEqual([{ op: "respond", requestId: "q3", value: "g" }])
  })

  test("input: the next allowed message in the thread is the answer", async () => {
    const s = setup()
    await ask(s, { requestId: "q4", kind: "input", title: "Branch name?" })
    expect(await s.approvals.takeInput(OTHER, ALICE, "nope")).toBe(false)
    expect(await s.approvals.takeInput(THREAD, ALICE, " feature/x ")).toBe(true)
    await flush()
    expect(s.session.calls).toEqual([{ op: "respond", requestId: "q4", value: "feature/x" }])
    expect(s.approvals.awaitingText(THREAD)).toBe(false)
  })

  test("ask: questions one by one, numbers pick options, other text is free", async () => {
    const s = setup()
    await ask(s, {
      requestId: "q5",
      kind: "ask",
      title: "Two questions",
      questions: [
        { question: "Language?", options: [{ label: "TS" }, { label: "Go" }] },
        { question: "Why?", options: [{ label: "Speed" }, { label: "Taste" }] },
      ],
    })
    expect(s.fake.textOf(s.fake.sent.at(-1)!)).toContain("(1/2) Language?")
    await s.approvals.takeInput(THREAD, OWNER, "2")
    expect(s.fake.textOf(s.fake.sent.at(-1)!)).toContain("(2/2) Why?")
    await s.approvals.takeInput(THREAD, OWNER, "because I like it")
    await flush()
    expect(s.session.calls).toEqual([
      {
        op: "respond",
        requestId: "q5",
        value: [{ selected: ["Go"] }, { selected: [], other: "because I like it" }],
      },
    ])
  })

  test("secret inputs, forms, diff reviews are cancelled with a note", async () => {
    for (const data of [
      { requestId: "x1", kind: "input", title: "API key", secret: true },
      { requestId: "x2", kind: "form", title: "Setup", fields: [] },
      { requestId: "x3", kind: "diff-review", title: "Review", diff: "", options: ["ok"] },
      { requestId: "x4", kind: "extension-settings", title: "Settings" },
    ]) {
      const s = setup()
      await s.approvals.onRequest(THREAD, s.session, data)
      expect(s.session.calls).toEqual([{ op: "respond", requestId: data.requestId, value: null }])
      expect(s.fake.textOf(s.fake.sent.at(-1)!)).toContain("needs an answer on the local machine")
      expect(s.approvals.pendingCount()).toBe(0)
    }
  })
})
