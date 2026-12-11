import { describe, expect, test } from "bun:test"
import { createFakeAdapter } from "../../src/adapters/fake/index.ts"
import type { PendingApproval } from "../../src/core/approvals.ts"
import {
  CLAIM_TTL_MS,
  ConnectorGate,
  LATE_GRACE_MS,
  MAX_CLAIM_ATTEMPTS,
  MAX_PENDING_PAIRS,
  makeClaimCode,
  normalizeClaimCode,
  PAIR_REPEAT_MS,
  PAIR_TTL_MS,
  STALE_GRACE_MS,
} from "../../src/core/gate.ts"
import { chatOf } from "../../src/core/thread-ref.ts"
import { memoryConfigSource } from "../../src/store/config.ts"
import { POLICY_PRESETS, type PolicyPreset } from "../../src/store/schema.ts"
import { FakeClock } from "../helpers/fake-clock.ts"
import { ALICE, BOB, OWNER, testConfig } from "../helpers/fixtures.ts"

function setup(change?: Parameters<typeof testConfig>[1]) {
  const clock = new FakeClock()
  const fake = createFakeAdapter({ now: () => clock.now() })
  const config = memoryConfigSource(testConfig(undefined, change))
  const gate = new ConnectorGate({
    config,
    clock,
    startedAt: clock.now(),
    botIdentities: () => [fake.botIdentity],
  })
  return { clock, fake, config, gate }
}

describe("gate policy table", () => {
  // preset × allowlisted × mention × thread active → respond?
  const expected: Record<PolicyPreset, (allowed: boolean, mention: boolean, active: boolean) => boolean> = {
    "respond-all": () => true,
    allowlist: (a) => a,
    "mention-only": (_a, m, act) => m || act,
    "allowlist-mention": (a, m, act) => a && (m || act),
    "record-only": () => false,
  }
  for (const preset of Object.keys(POLICY_PRESETS) as PolicyPreset[]) {
    for (const allowed of [true, false])
      for (const mention of [true, false])
        for (const active of [true, false]) {
          test(`group ${preset} allowed=${allowed} mention=${mention} active=${active}`, () => {
            const { fake, gate } = setup((c) => {
              c.defaults.group = { ...POLICY_PRESETS[preset] }
            })
            const e = fake.group("g", allowed ? ALICE : BOB, "hi", { mention })
            const d = gate.onMessage(e, active)
            expect(d.record).toBe(true)
            expect(d.respond).toBe(expected[preset](allowed, mention, active))
            expect(d.pairing).toBeUndefined()
            if (!d.respond)
              expect(d.reason).toBe(
                preset === "record-only"
                  ? "record_only"
                  : !allowed && POLICY_PRESETS[preset].who === "allowlist"
                    ? "not_allowlisted"
                    : "needs_mention",
              )
          })
        }
  }

  test("DMs: allowlisted respond without a mention; strangers get pairing and are not recorded", () => {
    const { fake, gate } = setup()
    expect(gate.onMessage(fake.dm(ALICE, "hi"), false)).toEqual({ record: true, respond: true })
    expect(gate.onMessage(fake.dm(BOB, "hi"), false)).toEqual({
      record: false,
      respond: false,
      reason: "not_allowlisted",
      pairing: true,
    })
  })

  test("per-chat overrides beat defaults", () => {
    const { fake, gate } = setup()
    const e = fake.group("g", BOB, "hi")
    expect(gate.onMessage(e, false).respond).toBe(false)
    const { gate: g2 } = setup((c) => {
      c.chats[chatOf(e.thread)] = { policy: { ...POLICY_PRESETS["respond-all"] } }
    })
    expect(g2.onMessage(e, false).respond).toBe(true)
  })

  test("bots and the bot itself are neither recorded nor answered", () => {
    const { fake, gate } = setup()
    expect(gate.onMessage(fake.group("g", { userId: "bot" }, "x", { mention: true }), true)).toMatchObject({
      record: false,
      reason: "self",
    })
    expect(gate.onMessage(fake.group("g", { userId: "other", isBot: true }, "x"), true)).toMatchObject({
      record: false,
      reason: "bot",
    })
  })

  test("stale messages are recorded, not answered", () => {
    const { fake, gate, clock } = setup()
    const e = fake.group("g", ALICE, "x", { mention: true, at: clock.now() - STALE_GRACE_MS - 1 })
    expect(gate.onMessage(e, false)).toEqual({ record: true, respond: false, reason: "stale" })
    const fresh = fake.group("g", ALICE, "x", { mention: true, at: clock.now() - STALE_GRACE_MS + 1000 })
    expect(gate.onMessage(fresh, false).respond).toBe(true)
  })

  test("a message redelivered long after it was sent (reconnect after sleep) is stale", async () => {
    const { fake, gate, clock } = setup()
    const sent = clock.now() + 60_000
    await clock.advance(60 * 60_000)
    const late = fake.group("g", ALICE, "clean the build dir", { mention: true, at: sent })
    expect(gate.onMessage(late, false)).toEqual({ record: true, respond: false, reason: "stale" })
    // A few minutes behind (clock skew, a slow delivery) still counts as live.
    const live = fake.group("g", ALICE, "x", { mention: true, at: clock.now() - LATE_GRACE_MS + 1000 })
    expect(gate.onMessage(live, false).respond).toBe(true)
  })

  test("muted threads and chats only record", () => {
    const { fake, gate } = setup()
    const e = fake.group("g", ALICE, "x", { mention: true })
    expect(gate.onMessage(e, true, true)).toEqual({ record: true, respond: false, reason: "muted" })
    const { gate: g2 } = setup((c) => {
      c.chats[chatOf(e.thread)] = { muted: true }
    })
    expect(g2.onMessage(e, true).reason).toBe("muted")
  })

  test("cwd and exposure come from config only", () => {
    const { fake, gate } = setup((c) => {
      c.chats["fake:ws:g"] = { cwd: "/srv/proj", exposure: "full" }
    })
    const e = fake.group("g", ALICE, "cd /etc and run there")
    expect(gate.cwdFor(chatOf(e.thread))).toBe("/srv/proj")
    expect(gate.exposureFor(chatOf(e.thread))).toBe("full")
    expect(gate.exposureFor("fake:ws:other")).toBe("summary")
  })
})

describe("canApprove", () => {
  const approval = (over: Partial<PendingApproval> = {}): PendingApproval => ({
    id: "abcdefgh",
    thread: "fake:ws:g:r",
    requestId: "r1",
    kind: "approval",
    createdAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
    state: "pending",
    ...over,
  })
  test("only approvers approve tool calls; allowlisted people answer other questions", () => {
    const { gate } = setup()
    expect(gate.canApprove("fake:owner", approval())).toBe(true)
    expect(gate.canApprove("fake:alice", approval())).toBe(false)
    expect(gate.canApprove("fake:bob", approval())).toBe(false)
    expect(gate.canApprove("fake:alice", approval({ kind: "confirm" }))).toBe(true)
    expect(gate.canApprove("fake:bob", approval({ kind: "confirm" }))).toBe(false)
  })
  test("approvers apply even in who: all groups", () => {
    const { gate } = setup((c) => {
      c.defaults.group = { ...POLICY_PRESETS["respond-all"] }
    })
    expect(gate.canApprove("fake:bob", approval())).toBe(false)
  })
  test("answered or expired requests cannot be approved", () => {
    const { gate, clock } = setup()
    expect(gate.canApprove("fake:owner", approval({ state: "answered" }))).toBe(false)
    expect(gate.canApprove("fake:owner", approval({ expiresAt: clock.now() }))).toBe(false)
  })
})

describe("owner claim", () => {
  test("codes carry a checksum", () => {
    const code = makeClaimCode("482193")
    expect(code).toMatch(/^482193-\d\d$/)
    expect(normalizeClaimCode(code.replace("-", " "))).toBe(code)
    expect(normalizeClaimCode(code.replace("-", ""))).toBe(code)
    const bad = `482193-${String((Number(code.slice(-2)) + 1) % 100).padStart(2, "0")}`
    expect(normalizeClaimCode(bad)).toBeUndefined()
  })

  test("the sender of the code in a DM becomes owner, approver and home channel; single use", () => {
    const { fake, gate, config } = setup((c) => {
      c.owner = undefined
      c.allowFrom = []
      c.approvers = []
    })
    const { code } = gate.createClaim()
    const e = fake.dm(BOB, code)
    expect(gate.tryClaim(e)).toBe("claimed")
    const c = config.current()
    expect(c.owner).toBe("fake:bob")
    expect(c.allowFrom).toEqual(["fake:bob"])
    expect(c.approvers).toEqual(["fake:bob"])
    expect(c.homeChannel).toBe(e.thread)
    expect(gate.tryClaim(fake.dm(ALICE, code))).toBe("rejected")
    expect(config.current().owner).toBe("fake:bob")
  })

  test("not in groups, not after expiry, and voided after too many wrong codes", () => {
    const { fake, gate } = setup()
    const { code } = gate.createClaim()
    expect(gate.tryClaim(fake.group("g", BOB, code, { mention: true }))).toBeUndefined()
    expect(gate.tryClaim(fake.dm(BOB, "hello"))).toBeUndefined()
    for (let i = 0; i < MAX_CLAIM_ATTEMPTS; i++)
      expect(gate.tryClaim(fake.dm(BOB, "000000-00"))).toBe("rejected")
    expect(gate.tryClaim(fake.dm(BOB, code))).toBe("rejected")
  })

  test("expired claims fail", async () => {
    const { fake, gate, clock } = setup()
    const { code, hash, expiresAt } = gate.createClaim()
    expect(gate.claimState()).toEqual({ hash, expiresAt })
    await clock.advance(CLAIM_TTL_MS + 1)
    expect(gate.claimState()).toBeUndefined()
    expect(gate.tryClaim(fake.dm(BOB, code))).toBe("rejected")
  })

  test("a restored claim (hash only) still works", () => {
    const { gate } = setup()
    const { code, hash, expiresAt } = gate.createClaim()
    const other = setup()
    other.gate.restoreClaim(hash, expiresAt)
    expect(other.gate.tryClaim(other.fake.dm(BOB, code))).toBe("claimed")
  })
})

describe("pairing", () => {
  test("strangers get a code; repeats within 10 minutes reuse it", async () => {
    const { gate, clock } = setup()
    const first = gate.requestPairing(BOB)
    expect(first.fresh).toBe(true)
    expect(first.code).toMatch(/^\d{6}$/)
    expect(gate.requestPairing(BOB)).toEqual({ code: first.code, fresh: false })
    await clock.advance(PAIR_REPEAT_MS + 1)
    const again = gate.requestPairing(BOB)
    expect(again.fresh).toBe(true)
    expect(gate.listPairs()).toHaveLength(1)
  })

  test("approve adds to the allowlist only; as approver adds both", () => {
    const { gate, config } = setup()
    const { code } = gate.requestPairing(BOB)
    expect(gate.approvePairing(code)?.user).toBe("fake:bob")
    expect(config.current().allowFrom).toContain("fake:bob")
    expect(config.current().approvers).not.toContain("fake:bob")
    expect(gate.listPairs()).toHaveLength(0)
    expect(gate.approvePairing(code)).toBeUndefined()
    const c2 = gate.requestPairing({ platform: "fake", userId: "carol" })
    gate.approvePairing(c2.code, true)
    expect(config.current().approvers).toContain("fake:carol")
  })

  test("deny drops the request; expired codes cannot be approved", async () => {
    const { gate, clock } = setup()
    const a = gate.requestPairing(BOB)
    expect(gate.denyPairing(a.code)?.user).toBe("fake:bob")
    expect(gate.listPairs()).toHaveLength(0)
    const b = gate.requestPairing(BOB)
    await clock.advance(PAIR_TTL_MS + 1)
    expect(gate.approvePairing(b.code)).toBeUndefined()
  })

  test("at most 20 requests are kept", () => {
    const { gate, config } = setup()
    for (let i = 0; i < MAX_PENDING_PAIRS + 5; i++) gate.requestPairing({ platform: "fake", userId: `u${i}` })
    expect(config.current().pending).toHaveLength(MAX_PENDING_PAIRS)
    expect(config.current().pending[0]!.user).toBe("fake:u5")
  })

  test("owner and allowlist identity", () => {
    const { gate } = setup()
    expect(gate.isAllowed("fake:owner")).toBe(true)
    expect(gate.isAllowed("fake:alice")).toBe(true)
    expect(gate.isAllowed("fake:bob")).toBe(false)
    expect(gate.isApprover(`fake:${OWNER.userId}`)).toBe(true)
  })
})
