import { expect, test } from "bun:test"
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { acquireLock, type IdentityProbe, lockHolder } from "../../src/hub/lock.ts"
import { ensureDir, paths } from "../../src/hub/store.ts"
import { sandbox } from "./helpers.ts"

const alive: IdentityProbe = async (pid) => ({ kind: "alive", identity: `id-${pid}` })

test("two concurrent hubs: exactly one gets the lock", async () => {
  const h = sandbox()
  try {
    const [a, b] = await Promise.all([
      acquireLock(h.home, { pid: 11, identity: "id-11", startedAt: 1 }, alive),
      acquireLock(h.home, { pid: 22, identity: "id-22", startedAt: 2 }, alive),
    ])
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1)
    const loser = a.ok ? b : a
    expect(loser.ok).toBe(false)
    if (!loser.ok) expect(loser.holder?.pid).toBe(a.ok ? 11 : 22)
    if (a.ok) a.release()
    if (b.ok) b.release()
    expect(existsSync(paths(h.home).lock)).toBe(false)
  } finally {
    h.cleanup()
  }
})

test("a lock held by a dead PID is taken over", async () => {
  const h = sandbox()
  try {
    ensureDir(h.home)
    writeFileSync(paths(h.home).lock, JSON.stringify({ pid: 999_999, identity: "x", startedAt: 1 }))
    const result = await acquireLock(h.home, { pid: 5, identity: "id-5", startedAt: 9 }, async () => ({
      kind: "dead",
    }))
    expect(result.ok).toBe(true)
    expect(JSON.parse(readFileSync(paths(h.home).lock, "utf8")).pid).toBe(5)
  } finally {
    h.cleanup()
  }
})

test("a reused PID (identity mismatch) is stale; a matching identity is a live hub", async () => {
  const h = sandbox()
  try {
    ensureDir(h.home)
    writeFileSync(paths(h.home).lock, JSON.stringify({ pid: 7, identity: "old-birth", startedAt: 1 }))
    const held = await acquireLock(h.home, { pid: 8, identity: "id-8", startedAt: 2 }, async () => ({
      kind: "alive",
      identity: "old-birth",
    }))
    expect(held.ok).toBe(false)
    expect(await lockHolder(h.home, async () => ({ kind: "alive", identity: "old-birth" }))).toMatchObject({
      pid: 7,
    })
    const taken = await acquireLock(h.home, { pid: 8, identity: "id-8", startedAt: 2 }, async () => ({
      kind: "alive",
      identity: "new-birth",
    }))
    expect(taken.ok).toBe(true)
  } finally {
    h.cleanup()
  }
})

test("an unknown identity never authorizes a takeover; a fresh unreadable lock counts as held", async () => {
  const h = sandbox()
  try {
    ensureDir(h.home)
    writeFileSync(paths(h.home).lock, JSON.stringify({ pid: 7, identity: "b", startedAt: 1 }))
    expect(
      (await acquireLock(h.home, { pid: 8, identity: null, startedAt: 2 }, async () => ({ kind: "unknown" })))
        .ok,
    ).toBe(false)
    writeFileSync(paths(h.home).lock, "")
    expect((await acquireLock(h.home, { pid: 8, identity: null, startedAt: 2 }, alive)).ok).toBe(false)
    const old = new Date(Date.now() - 60_000)
    utimesSync(paths(h.home).lock, old, old)
    expect((await acquireLock(h.home, { pid: 8, identity: null, startedAt: 2 }, alive)).ok).toBe(true)
  } finally {
    h.cleanup()
  }
})

test("release leaves a lock that another hub took over in place", async () => {
  const h = sandbox()
  try {
    const mine = await acquireLock(h.home, { pid: 1, identity: "a", startedAt: 1 }, alive)
    expect(mine.ok).toBe(true)
    writeFileSync(paths(h.home).lock, JSON.stringify({ pid: 2, identity: "b", startedAt: 2 }))
    if (mine.ok) mine.release()
    expect(existsSync(paths(h.home).lock)).toBe(true)
  } finally {
    h.cleanup()
  }
})

test("two starts that probed the same stale holder: the second does not remove the first's new lock", async () => {
  const h = sandbox()
  try {
    ensureDir(h.home)
    writeFileSync(paths(h.home).lock, JSON.stringify({ pid: 999_999, identity: "x", startedAt: 1 }))
    let a: Awaited<ReturnType<typeof acquireLock>> | undefined
    // B is slow to probe the stale holder; A probes, takes over and creates its lock meanwhile.
    const b = await acquireLock(h.home, { pid: 22, identity: "id-22", startedAt: 3 }, async () => {
      a = await acquireLock(h.home, { pid: 11, identity: "id-11", startedAt: 2 }, async () => ({
        kind: "dead",
      }))
      return { kind: "dead" }
    })
    expect(a?.ok).toBe(true)
    expect(b.ok).toBe(false)
    if (!b.ok) expect(b.holder?.pid).toBe(11)
    expect(JSON.parse(readFileSync(paths(h.home).lock, "utf8")).pid).toBe(11)
    expect(existsSync(`${paths(h.home).lock}.takeover`)).toBe(false)
  } finally {
    h.cleanup()
  }
})

test("a takeover marker left by a dead process does not block a takeover for long", async () => {
  const h = sandbox()
  try {
    ensureDir(h.home)
    writeFileSync(paths(h.home).lock, JSON.stringify({ pid: 999_999, identity: "x", startedAt: 1 }))
    const marker = `${paths(h.home).lock}.takeover`
    writeFileSync(marker, JSON.stringify({ pid: 999_998, identity: "y", startedAt: 1 }))
    const dead: IdentityProbe = async () => ({ kind: "dead" })
    expect((await acquireLock(h.home, { pid: 5, identity: "id-5", startedAt: 9 }, dead)).ok).toBe(false)
    const old = new Date(Date.now() - 60_000)
    utimesSync(marker, old, old)
    expect((await acquireLock(h.home, { pid: 5, identity: "id-5", startedAt: 9 }, dead)).ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
  } finally {
    h.cleanup()
  }
})
