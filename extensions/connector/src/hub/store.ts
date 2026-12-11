/**
 * The files the hub, the CLI and the TUI share under <home>/connector/ (spec §10.1).
 *
 * Integration note: builder A's src/store/* owns config/credentials/threads persistence for the
 * core. This module is C's side of the same files (hub.json, hub.lock, hub.log are C-only), using
 * the same validateConfig and atomic-write rules, so the hub and the UI work when the hub is down.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import type { RunCommandOptions, RunCommandResult } from "@amira/api"
import type { ThreadRef } from "../core/types.ts"
import { type ConfigPatch, type ConnectorConfig, defaultConfig, validateConfig } from "../store/schema.ts"

export class HubError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 | 3 | 4 = 1,
    readonly code = "error",
  ) {
    super(message)
    this.name = "HubError"
  }
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export function connectorDir(home: string): string {
  return path.join(home, "connector")
}
export const paths = (home: string) => {
  const dir = connectorDir(home)
  return {
    dir,
    config: path.join(dir, "config.json"),
    credentials: path.join(dir, "credentials.json"),
    threads: path.join(dir, "threads.json"),
    hub: path.join(dir, "hub.json"),
    lock: path.join(dir, "hub.lock"),
    log: path.join(dir, "hub.log"),
  }
}

/** `\\.\pipe\amira-connector-<sha256(home)[:12]>`, or a socket in the connector directory. */
export function endpointFor(home: string, platform = process.platform): string {
  const id = createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 12)
  return platform === "win32"
    ? `\\\\.\\pipe\\amira-connector-${id}`
    : path.join(connectorDir(home), "hub.sock")
}

export function privateMode(file: string, mode: number): void {
  if (process.platform !== "win32") chmodSync(file, mode)
}

export function ensureDir(home: string): string {
  const dir = connectorDir(home)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (lstatSync(dir).isSymbolicLink()) throw new HubError("The connector directory must not be a symlink")
  privateMode(dir, 0o700)
  return dir
}

export type RunCommand = (argv: string[], options: RunCommandOptions) => Promise<RunCommandResult>

/** 0700 on Unix; on Windows an ACL that only the current user can read (agent-bridge secureStore). */
export async function secureDir(home: string, run: RunCommand): Promise<void> {
  const dir = ensureDir(home)
  if (process.platform !== "win32") return
  const quoted = dir.replaceAll("'", "''")
  const script =
    `$ErrorActionPreference = 'Stop'; $dir = '${quoted}'; ` +
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
    "$acl = [System.Security.AccessControl.DirectorySecurity]::new(); " +
    "$acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); " +
    "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'); " +
    "$acl.AddAccessRule($rule); [System.IO.Directory]::SetAccessControl($dir, $acl); " +
    "Get-ChildItem -LiteralPath $dir -File | ForEach-Object { $f = [System.Security.AccessControl.FileSecurity]::new(); $f.SetOwner($sid); $f.SetAccessRuleProtection($true, $false); $f.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow')); [System.IO.File]::SetAccessControl($_.FullName, $f) }"
  const result = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], {
    cwd: dir,
    timeoutMs: 15_000,
    signal: new AbortController().signal,
  })
  if (result.exitCode !== 0)
    throw new HubError(`Cannot secure ${dir}; check Windows file permissions: ${result.output.trim()}`)
}

export function atomicWrite(file: string, text: string): void {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" })
    renameSync(temp, file)
    privateMode(file, 0o600)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

function readJsonFile(file: string): unknown {
  if (lstatSync(file).isSymbolicLink()) throw new HubError(`${path.basename(file)} must not be a symlink`)
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new HubError(`${path.basename(file)} is not valid JSON: ${errorMessage(error)}`)
  }
}

// ---------- config.json ----------

export function readConfig(home: string): ConnectorConfig | undefined {
  const file = paths(home).config
  if (!existsSync(file)) return undefined
  const checked = validateConfig(readJsonFile(file))
  if (!checked.ok) throw new HubError(`config.json is invalid: ${checked.errors.join("; ")}`)
  return checked.config
}

/** Validates, writes atomically and bumps rev. Returns the config as written. */
export function writeConfig(home: string, config: ConnectorConfig): ConnectorConfig {
  const next = { ...config, rev: config.rev + 1 }
  const checked = validateConfig(next)
  if (!checked.ok) throw new HubError(`Invalid config: ${checked.errors.join("; ")}`, 2, "invalid")
  ensureDir(home)
  atomicWrite(paths(home).config, `${JSON.stringify(next, null, 2)}\n`)
  return next
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)

/** Deep merge; arrays are replaced; `null` deletes a key (handy for clearing overrides). */
export function mergePatch<T>(base: T, patch: unknown): T {
  if (!isPlain(patch) || !isPlain(base)) return (patch === undefined ? base : patch) as T
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue
    if (value === null) delete out[key]
    else if (value === undefined) continue
    else out[key] = isPlain(value) && isPlain(out[key]) ? mergePatch(out[key], value) : value
  }
  return out as T
}

/** Applies a patch against an expected rev; throws code "conflict" when rev moved on. */
export function patchConfigFile(home: string, rev: number, patch: ConfigPatch): ConnectorConfig {
  const current = readConfig(home)
  if (!current) throw new HubError("Connector is not set up; run amira connector setup", 4, "not_found")
  if (current.rev !== rev)
    throw new HubError(`Config changed elsewhere (rev ${current.rev}, expected ${rev})`, 1, "conflict")
  const { version: _v, rev: _r, ...rest } = patch as Record<string, unknown>
  return writeConfig(home, mergePatch(current, rest))
}

export function freshConfig(cwd: string): ConnectorConfig {
  return defaultConfig(cwd)
}

/** `a.b.c` lookup used by `config get <path>`. */
export function getPath(value: unknown, dotted: string | undefined): unknown {
  if (!dotted) return value
  let cur = value
  for (const part of dotted.split(".")) {
    if (!isPlain(cur) || !(part in cur)) return undefined
    cur = cur[part]
  }
  return cur
}

/** Builds a nested patch from `a.b.c` and a value. */
export function patchAt(dotted: string, value: unknown): ConfigPatch {
  const parts = dotted.split(".").filter(Boolean)
  if (!parts.length || parts.some((p) => ["__proto__", "constructor", "prototype"].includes(p)))
    throw new HubError("Invalid config path", 2, "invalid")
  if (parts[0] === "version" || parts[0] === "rev")
    throw new HubError(`${parts[0]} is managed by the connector`, 2)
  let out: unknown = value
  for (let i = parts.length - 1; i >= 0; i--) out = { [parts[i]!]: out }
  return out as ConfigPatch
}

// ---------- credentials.json ----------

export interface LarkCredentials {
  appId: string
  appSecret: string
  brand: "feishu" | "lark"
}
export interface CredentialsFile {
  version: 1
  lark?: LarkCredentials
}

export function readCredentialsFile(home: string): CredentialsFile {
  const file = paths(home).credentials
  if (!existsSync(file)) return { version: 1 }
  const raw = readJsonFile(file) as CredentialsFile
  if (!isPlain(raw) || raw.version !== 1) throw new HubError("credentials.json is invalid")
  return raw
}

/** Env vars win over credentials.json (spec §10.1); brand falls back to the config's. */
export function resolveLarkCredentials(
  home: string,
  env: Record<string, string | undefined> = process.env,
  config?: ConnectorConfig,
): (LarkCredentials & { source: "env" | "file" }) | undefined {
  const file = readCredentialsFile(home).lark
  const appId = env.AMIRA_CONNECTOR_LARK_APP_ID || file?.appId || config?.platforms.lark?.appId
  const appSecret = env.AMIRA_CONNECTOR_LARK_APP_SECRET || file?.appSecret
  if (!appId || !appSecret) return undefined
  const brand = file?.brand ?? config?.platforms.lark?.brand ?? "feishu"
  return { appId, appSecret, brand, source: env.AMIRA_CONNECTOR_LARK_APP_SECRET ? "env" : "file" }
}

export function writeLarkCredentials(home: string, lark: LarkCredentials): void {
  if (!/^cli_[0-9a-fA-F]{16}$/.test(lark.appId))
    throw new HubError("App ID must look like cli_ + 16 hex digits", 2)
  if (!lark.appSecret.trim()) throw new HubError("App Secret is empty", 2)
  ensureDir(home)
  const current = readCredentialsFile(home)
  atomicWrite(paths(home).credentials, `${JSON.stringify({ ...current, version: 1, lark }, null, 2)}\n`)
}

export const maskAppId = (appId: string | undefined): string => (appId ? `${appId.slice(0, 7)}…` : "-")
export const maskSecret = (secret: string | undefined): string => (secret ? `****${secret.slice(-4)}` : "-")

// ---------- hub.json ----------

export type HubFileStatus = "starting" | "running" | "auth_failed" | "stopping" | "stopped"
export interface HubInfo {
  pid: number
  identity: string | null
  endpoint: string
  token: string
  version: string
  status: HubFileStatus
  startedAt: number
  lastError?: string
  claimHash?: string
  claimExpiresAt?: number
}

export function readHubInfo(home: string): HubInfo | undefined {
  const file = paths(home).hub
  if (!existsSync(file)) return undefined
  try {
    const info = readJsonFile(file) as HubInfo
    if (
      !isPlain(info) ||
      info.endpoint !== endpointFor(home) ||
      typeof info.token !== "string" ||
      !/^[a-f0-9]{64}$/.test(info.token) ||
      !Number.isSafeInteger(info.pid)
    )
      return undefined
    return info
  } catch {
    return undefined
  }
}

export function writeHubInfo(home: string, info: HubInfo): void {
  ensureDir(home)
  atomicWrite(paths(home).hub, `${JSON.stringify(info)}\n`)
}

/** Never print hub.json directly: it holds the IPC token. */
export function publicHubInfo(info: HubInfo): Omit<HubInfo, "token" | "claimHash"> {
  const { token: _t, claimHash: _c, ...rest } = info
  return rest
}

export const newToken = (): string => randomBytes(32).toString("hex")

// ---------- threads.json (read-only here; the core writes it) ----------

export interface ThreadRecordLite {
  thread: ThreadRef
  chat: string
  chatName?: string
  title?: string
  sessionId?: string
  cwd: string
  createdAt: number
  lastActiveAt: number
  muted?: boolean
}

export function readThreadsFile(home: string): ThreadRecordLite[] {
  const file = paths(home).threads
  if (!existsSync(file)) return []
  try {
    const raw = readJsonFile(file) as { threads?: Record<string, ThreadRecordLite> }
    return Object.values(isPlain(raw?.threads) ? raw.threads : {}).filter(
      (t) => isPlain(t) && typeof t.thread === "string",
    )
  } catch {
    return []
  }
}

export function isDirectory(dir: string): boolean {
  try {
    return path.isAbsolute(dir) && statSync(dir).isDirectory()
  } catch {
    return false
  }
}
