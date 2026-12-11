/**
 * Single-instance hub lock (spec §11.1): `hub.lock` created with "wx" holds {pid, identity,
 * startedAt}. identity is the process birth time, so a reused PID never looks like a live hub.
 */
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs"
import { ensureDir, paths, type RunCommand } from "./store.ts"

export type IdentityResult = { kind: "alive"; identity: string } | { kind: "dead" | "unknown" }
export type IdentityProbe = (pid: number) => Promise<IdentityResult>

/** A process birth identity (agent-bridge processIdentity). Unknown never authorizes a takeover. */
export async function processIdentity(pid: number, run: RunCommand): Promise<IdentityResult> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { kind: "dead" }
  try {
    process.kill(pid, 0)
  } catch (error) {
    return { kind: (error as { code?: string }).code === "ESRCH" ? "dead" : "unknown" }
  }
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      return ticks ? { kind: "alive", identity: `linux:${boot}:${ticks}` } : { kind: "unknown" }
    }
    const argv =
      process.platform === "win32"
        ? [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString()`,
          ]
        : ["ps", "-p", String(pid), "-o", "lstart="]
    const result = await run(argv, {
      cwd: process.cwd(),
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      stdoutOnly: true,
    })
    const birth = result.output.trim()
    return result.exitCode === 0 && birth
      ? { kind: "alive", identity: `${process.platform}:${birth}` }
      : { kind: "unknown" }
  } catch {
    return { kind: "unknown" }
  }
}

export interface LockInfo {
  pid: number
  identity: string | null
  startedAt: number
}

export type LockResult = { ok: true; release(): void } | { ok: false; holder: LockInfo | undefined }

function readLock(file: string): LockInfo | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as LockInfo
    return Number.isSafeInteger(value.pid) ? value : undefined
  } catch {
    return undefined
  }
}

function tryCreate(file: string, info: LockInfo): boolean {
  let fd: number
  try {
    fd = openSync(file, "wx", 0o600)
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return false
    throw error
  }
  try {
    writeSync(fd, JSON.stringify(info))
  } finally {
    closeSync(fd)
  }
  return true
}

/** A takeover marker older than this was left by a process that died mid-takeover. */
const TAKEOVER_STALE_MS = 30_000

function sameHolder(a: LockInfo | undefined, b: LockInfo | undefined): boolean {
  return Boolean(a && b && a.pid === b.pid && a.startedAt === b.startedAt)
}

/** Creates `<lock>.takeover` (removing one left by a dead process); false when another holds it. */
function takeTakeover(file: string, self: LockInfo, now: () => number): boolean {
  if (tryCreate(file, self)) return true
  let age = 0
  try {
    age = now() - statSync(file).mtimeMs
  } catch {
    return tryCreate(file, self)
  }
  if (age < TAKEOVER_STALE_MS) return false
  try {
    unlinkSync(file)
  } catch {}
  return tryCreate(file, self)
}

/**
 * Takes the lock, or reports the live holder. A lock whose process is dead or whose identity
 * differs is stale and is replaced. An unreadable lock younger than 5 s is being written by a
 * starting hub and counts as held.
 *
 * The replacement runs under `<lock>.takeover` and re-reads the lock first: two starts that both
 * probed the same stale holder must not both unlink, or the second removes the lock the first
 * just created (and on POSIX its socket too, see listenHub) and two hubs run.
 */
export async function acquireLock(
  home: string,
  self: LockInfo,
  probe: IdentityProbe,
  now: () => number = Date.now,
): Promise<LockResult> {
  ensureDir(home)
  const file = paths(home).lock
  const acquired = (): LockResult => ({
    ok: true,
    release() {
      const current = readLock(file)
      if (current && current.pid === self.pid && current.startedAt === self.startedAt && existsSync(file))
        unlinkSync(file)
    },
  })
  if (tryCreate(file, self)) return acquired()
  const holder = readLock(file)
  if (!holder) {
    let age = Number.POSITIVE_INFINITY
    try {
      age = now() - statSync(file).mtimeMs
    } catch {}
    if (age < 5000) return { ok: false, holder: undefined }
  } else {
    const identity = await probe(holder.pid)
    const alive =
      identity.kind === "unknown" ||
      (identity.kind === "alive" && (holder.identity === null || identity.identity === holder.identity))
    if (alive) return { ok: false, holder }
  }
  const takeover = `${file}.takeover`
  if (!takeTakeover(takeover, self, now)) return { ok: false, holder: readLock(file) ?? holder }
  try {
    if (existsSync(file)) {
      const current = readLock(file)
      // Replaced since we looked (another start won the takeover, or a starting hub finished
      // writing an unreadable lock): that lock is not ours to remove.
      if (holder ? !sameHolder(current, holder) : current !== undefined) return { ok: false, holder: current }
      try {
        unlinkSync(file)
      } catch {}
    }
    return tryCreate(file, self) ? acquired() : { ok: false, holder: readLock(file) }
  } finally {
    try {
      unlinkSync(takeover)
    } catch {}
  }
}

/** Whether a lock is held by a live process (for status / stop). */
export async function lockHolder(home: string, probe: IdentityProbe): Promise<LockInfo | undefined> {
  const holder = readLock(paths(home).lock)
  if (!holder) return undefined
  const identity = await probe(holder.pid)
  if (identity.kind === "dead") return undefined
  if (identity.kind === "alive" && holder.identity !== null && identity.identity !== holder.identity)
    return undefined
  return holder
}
