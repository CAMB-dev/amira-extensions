import { existsSync } from "node:fs"
import { readJsonFile, writeJsonAtomic } from "./atomic.ts"
import { connectorPaths } from "./paths.ts"
import { ensurePrivateDir, type SecureOptions, secureFile } from "./secure.ts"

export interface LarkCredentials {
  appId: string
  appSecret: string
  brand: "feishu" | "lark"
}
export interface CredentialsFile {
  version: 1
  lark?: LarkCredentials
}
export type CredentialSource = "env" | "file"

export const ENV_APP_ID = "AMIRA_CONNECTOR_LARK_APP_ID"
export const ENV_APP_SECRET = "AMIRA_CONNECTOR_LARK_APP_SECRET"

function isLark(value: unknown): value is LarkCredentials {
  const v = value as Record<string, unknown> | null
  return (
    !!v &&
    typeof v === "object" &&
    typeof v.appId === "string" &&
    typeof v.appSecret === "string" &&
    (v.brand === "feishu" || v.brand === "lark")
  )
}

/** credentials.json as stored; an empty file when there is none. */
export function readCredentialsFile(home: string): CredentialsFile {
  const raw = readJsonFile(connectorPaths(home).credentials) as Record<string, unknown> | undefined
  if (raw === undefined) return { version: 1 }
  if (!raw || typeof raw !== "object" || raw.version !== 1) throw new Error("credentials.json is invalid")
  return { version: 1, ...(isLark(raw.lark) ? { lark: raw.lark } : {}) }
}

/**
 * The lark credentials in effect: the environment variables override credentials.json (both
 * must be set to count). `brand` falls back to the file, then to `fallbackBrand`.
 */
export function resolveLarkCredentials(
  home: string,
  env: Record<string, string | undefined> = process.env,
  fallbackBrand: "feishu" | "lark" = "feishu",
): (LarkCredentials & { source: CredentialSource }) | undefined {
  let file: CredentialsFile = { version: 1 }
  try {
    file = readCredentialsFile(home)
  } catch {}
  const appId = env[ENV_APP_ID]
  const appSecret = env[ENV_APP_SECRET]
  if (appId && appSecret) return { appId, appSecret, brand: file.lark?.brand ?? fallbackBrand, source: "env" }
  return file.lark ? { ...file.lark, source: "file" } : undefined
}

/** Saves the lark credentials (0600, and on Windows an ACL for the current user only). */
export async function writeLarkCredentials(
  home: string,
  lark: LarkCredentials,
  opts: SecureOptions = {},
): Promise<string | undefined> {
  const paths = connectorPaths(home)
  ensurePrivateDir(paths.dir)
  let file: CredentialsFile = { version: 1 }
  try {
    file = readCredentialsFile(home)
  } catch {}
  writeJsonAtomic(paths.credentials, { ...file, version: 1, lark })
  return secureFile(paths.credentials, opts)
}

export function hasCredentialsFile(home: string): boolean {
  return existsSync(connectorPaths(home).credentials)
}
