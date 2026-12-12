import { expect, test } from "bun:test"
import { spendText, swarmSpend } from "../src/spend.ts"
import type { SwarmReport } from "../src/swarm.ts"
import { reportText } from "../src/swarm.ts"

test("swarmSpend sums known costs and tokens when every member is known", () => {
  expect(
    swarmSpend([
      { cost: 0.1, tokens: 600 },
      { cost: 0.32, tokens: 700 },
    ]),
  ).toEqual({
    cost: 0.1 + 0.32,
    costPartial: false,
    tokens: 1300,
  })
})

test("swarmSpend marks a known subtotal partial when another member's cost is unknown", () => {
  expect(swarmSpend([{ cost: 0.42, tokens: 1_000_000 }, { tokens: 300_000 }])).toEqual({
    cost: 0.42,
    costPartial: true,
    tokens: 1_300_000,
  })
  expect(swarmSpend([{ cost: 0.42 }, {}])).toEqual({ cost: 0.42, costPartial: true })
})

test("swarmSpend is undefined when no cost or token is known", () => {
  expect(swarmSpend([{}, {}])).toEqual({ costPartial: false })
  expect(swarmSpend([])).toEqual({ costPartial: false })
})

test("swarmSpend sums tokens alone when no cost is known", () => {
  expect(swarmSpend([{ tokens: 12_000 }, {}])).toEqual({ costPartial: false, tokens: 12_000 })
})

test("known zero cost and tokens are known, not unknown", () => {
  expect(
    swarmSpend([
      { cost: 0, tokens: 0 },
      { cost: 0, tokens: 0 },
    ]),
  ).toEqual({
    cost: 0,
    costPartial: false,
    tokens: 0,
  })
})

test("spendText formats cost and tokens, with a partial marker only for a partial cost", () => {
  expect(spendText({ cost: 0.42, costPartial: false, tokens: 1_300_000 })).toBe("$0.42 · 1.3M tokens")
  expect(spendText({ cost: 0.42, costPartial: true, tokens: 1_300_000 })).toBe("≥$0.42 · 1.3M tokens")
  expect(spendText({ cost: 0.42, costPartial: false })).toBe("$0.42")
  expect(spendText({ costPartial: false, tokens: 12_000 })).toBe("cost unknown · 12k tokens")
  expect(spendText({ costPartial: false })).toBe("")
  expect(spendText({ cost: 0, costPartial: false, tokens: 0 })).toBe("$0.00 · 0 tokens")
})

test("spendText formats token counts below a thousand plainly, then in k and M", () => {
  const tokens = (n: number) => spendText({ costPartial: false, tokens: n })
  expect(tokens(999)).toBe("cost unknown · 999 tokens")
  expect(tokens(1_000)).toBe("cost unknown · 1k tokens")
  expect(tokens(12_345)).toBe("cost unknown · 12k tokens")
  expect(tokens(999_999)).toBe("cost unknown · 1.0M tokens")
  expect(tokens(1_300_000)).toBe("cost unknown · 1.3M tokens")
  expect(tokens(1_000_000)).toBe("cost unknown · 1.0M tokens")
})

const report = (members: SwarmReport["members"]): SwarmReport => ({
  id: "sw1",
  goal: "Compare options",
  reason: "every member is idle",
  members,
  board: [],
  messages: 0,
  tokens: 0,
  durationMs: 1000,
  undelivered: 0,
})

test("reportText adds the spent line after the ended line when a member cost is known", () => {
  const text = reportText(
    report([
      {
        name: "writer",
        role: "writer",
        status: "done",
        text: "done",
        turns: 1,
        cost: 0.42,
        tokens: 1_300_000,
      },
      { name: "reviewer", role: "reviewer", status: "done", text: "done", turns: 1 },
    ]),
  )
  const lines = text.split("\n")
  expect(lines[0]).toBe("Swarm sw1 ended: every member is idle.")
  expect(lines[1]).toBe("Spent: ≥$0.42 · 1.3M tokens (members only; your own turns are not counted).")
  expect(lines[2]).toBe("Goal: Compare options")
  expect(lines[3]).toContain("2 members")
})

test("reportText omits the spent line when nothing is known", () => {
  const text = reportText(
    report([{ name: "writer", role: "writer", status: "done", text: "done", turns: 1 }]),
  )
  expect(text).not.toContain("Spent:")
})
