import { spawn } from "node:child_process"
import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs"

/** Runs a program; injectable for tests and for the package-command runCommand. */
export type RunProgram = (argv: string[]) => Promise<{ exitCode: number | null; output: string }>

export const runProgram: RunProgram = (argv) =>
  new Promise((resolve) => {
    const [cmd, ...args] = argv
    let output = ""
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd!, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (error) {
      resolve({ exitCode: null, output: String(error) })
      return
    }
    const timer = setTimeout(() => child.kill(), 20_000)
    child.stdout?.on("data", (d) => {
      output += String(d)
    })
    child.stderr?.on("data", (d) => {
      output += String(d)
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ exitCode: null, output: error.message })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code, output })
    })
  })

export interface SecureOptions {
  platform?: string
  env?: Record<string, string | undefined>
  run?: RunProgram
}

/** Creates `dir` (0700) if missing; refuses a symlink, which could point anywhere. */
export function ensurePrivateDir(dir: string, platform: string = process.platform): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} must not be a symlink`)
  if (platform !== "win32" && (statSync(dir).mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
}

/** POSIX: 0600. Windows relies on the directory ACL (see secureDir) plus icacls per file. */
export function privateFileMode(file: string, platform: string = process.platform): void {
  if (platform !== "win32" && (statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600)
}

function principal(env: Record<string, string | undefined>): string | undefined {
  const user = env.USERNAME
  if (!user) return undefined
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user
}

/**
 * Makes `dir` private to the current user and checks it again on every start: POSIX mode 0700;
 * on Windows inheritance is removed and only the current user gets full control, inherited by
 * the files created inside (icacls). Resolves with a warning when that did not work.
 */
export async function secureDir(dir: string, opts: SecureOptions = {}): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform
  ensurePrivateDir(dir, platform)
  if (platform !== "win32") return undefined
  const who = principal(opts.env ?? process.env)
  if (!who) return `could not restrict ${dir} to your user: USERNAME is not set`
  return icacls(opts, [dir, "/inheritance:r", "/grant:r", `${who}:(OI)(CI)F`], dir)
}

/** Restricts one file (credentials.json) to the current user, on top of the directory ACL. */
export async function secureFile(file: string, opts: SecureOptions = {}): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform
  if (platform !== "win32") {
    privateFileMode(file, platform)
    return undefined
  }
  const who = principal(opts.env ?? process.env)
  if (!who) return `could not restrict ${file} to your user: USERNAME is not set`
  return icacls(opts, [file, "/inheritance:r", "/grant:r", `${who}:F`], file)
}

async function icacls(opts: SecureOptions, args: string[], target: string): Promise<string | undefined> {
  try {
    const r = await (opts.run ?? runProgram)(["icacls", ...args])
    if (r.exitCode === 0) return undefined
    const why = r.output.replace(/\s+/g, " ").trim().slice(0, 200)
    return `could not restrict ${target} to your user (icacls: ${why || `exit ${r.exitCode}`})`
  } catch (error) {
    return `could not restrict ${target} to your user: ${error instanceof Error ? error.message : String(error)}`
  }
}
