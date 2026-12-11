import { type FSWatcher, watch } from "node:fs"
import { readJsonFile, writeJsonAtomic } from "./atomic.ts"
import { connectorPaths } from "./paths.ts"
import { type ConfigPatch, type ConnectorConfig, validateConfig } from "./schema.ts"
import { ensurePrivateDir } from "./secure.ts"

export class ConfigError extends Error {
  constructor(
    readonly code: "invalid" | "conflict",
    message: string,
    readonly errors: string[] = [],
  ) {
    super(message)
    this.name = "ConfigError"
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Deep-merges `patch` into a copy of `config`: objects merge, arrays and scalars replace, and
 * `null` deletes the key (e.g. `{owner: null}` or `{chats: {"lark:…": null}}`). `version` and
 * `rev` in a patch are ignored.
 */
export function applyPatch(config: ConnectorConfig, patch: ConfigPatch): ConnectorConfig {
  const merge = (base: unknown, change: unknown): unknown => {
    if (!isPlainObject(change)) return structuredClone(change)
    const out: Record<string, unknown> = isPlainObject(base) ? { ...base } : {}
    for (const [key, value] of Object.entries(change)) {
      if (value === undefined) continue
      if (value === null) delete out[key]
      else out[key] = merge(out[key], value)
    }
    return out
  }
  const { version: _v, rev: _r, ...rest } = patch as ConfigPatch & { version?: unknown; rev?: unknown }
  const next = merge(structuredClone(config), rest) as ConnectorConfig
  next.version = config.version
  next.rev = config.rev
  return next
}

/** The validated config.json, or undefined when there is none. Throws ConfigError when invalid. */
export function readConfig(home: string): ConnectorConfig | undefined {
  let raw: unknown
  try {
    raw = readJsonFile(connectorPaths(home).config)
  } catch (error) {
    throw new ConfigError("invalid", `config.json cannot be read: ${(error as Error).message}`)
  }
  if (raw === undefined) return undefined
  const result = validateConfig(raw)
  if (!result.ok)
    throw new ConfigError("invalid", `config.json is invalid: ${result.errors.join("; ")}`, result.errors)
  return result.config
}

/**
 * Validates and writes `config` atomically with rev = (rev on disk) + 1; returns what was
 * written. The hub and, when no hub runs, the TUI and CLI all write through here.
 */
export function writeConfig(home: string, config: ConnectorConfig): ConnectorConfig {
  const paths = connectorPaths(home)
  ensurePrivateDir(paths.dir)
  let onDisk: ConnectorConfig | undefined
  try {
    onDisk = readConfig(home)
  } catch {
    onDisk = undefined // A broken file is replaced by a valid one.
  }
  const next = { ...config, rev: Math.max(onDisk?.rev ?? 0, config.rev) + 1 }
  const result = validateConfig(next)
  if (!result.ok)
    throw new ConfigError("invalid", `Invalid config: ${result.errors.join("; ")}`, result.errors)
  writeJsonAtomic(paths.config, result.config)
  return result.config
}

/** config.patch: refuses with `conflict` when `rev` is not the rev on disk. */
export function patchConfig(home: string, rev: number, patch: ConfigPatch): ConnectorConfig {
  const current = readConfig(home)
  if (!current) throw new ConfigError("invalid", "There is no config.json yet; run setup first")
  if (current.rev !== rev)
    throw new ConfigError("conflict", `The config changed elsewhere (rev ${current.rev}, expected ${rev})`)
  return writeConfig(home, applyPatch(current, patch))
}

/** Reads the latest config, lets `mutate` change a copy, and writes it. */
export function updateConfig(home: string, mutate: (draft: ConnectorConfig) => void): ConnectorConfig {
  const current = readConfig(home)
  if (!current) throw new ConfigError("invalid", "There is no config.json yet; run setup first")
  const draft = structuredClone(current)
  mutate(draft)
  return writeConfig(home, draft)
}

/** Where core reads the live config and writes the few changes it makes (pairing, owner claim). */
export interface ConfigSource {
  current(): ConnectorConfig
  update(mutate: (draft: ConnectorConfig) => void): ConnectorConfig
}

/** A config.json-backed source; `reload()` after the file changed (see watchConfig). */
export class FileConfigSource implements ConfigSource {
  private config: ConnectorConfig
  constructor(
    readonly home: string,
    initial?: ConnectorConfig,
  ) {
    const loaded = initial ?? readConfig(home)
    if (!loaded) throw new ConfigError("invalid", "There is no config.json yet; run setup first")
    this.config = loaded
  }
  current(): ConnectorConfig {
    return this.config
  }
  /** Re-reads config.json; on an invalid file keeps the old config and throws. */
  reload(): ConnectorConfig {
    const loaded = readConfig(this.home)
    if (loaded) this.config = loaded
    return this.config
  }
  update(mutate: (draft: ConnectorConfig) => void): ConnectorConfig {
    this.config = updateConfig(this.home, mutate)
    return this.config
  }
  patch(rev: number, patch: ConfigPatch): ConnectorConfig {
    this.config = patchConfig(this.home, rev, patch)
    return this.config
  }
}

/** An in-memory source, for tests and dry runs. */
export function memoryConfigSource(
  initial: ConnectorConfig,
): ConfigSource & { set(c: ConnectorConfig): void } {
  let config = initial
  return {
    current: () => config,
    update(mutate) {
      const draft = structuredClone(config)
      mutate(draft)
      const result = validateConfig({ ...draft, rev: config.rev + 1 })
      if (!result.ok) throw new ConfigError("invalid", result.errors.join("; "), result.errors)
      config = result.config
      return config
    },
    set(next) {
      config = next
    },
  }
}

/** Calls `onChange` (debounced) when config.json changes; returns a stop function. */
export function watchConfig(home: string, onChange: () => void, debounceMs = 300): () => void {
  const paths = connectorPaths(home)
  ensurePrivateDir(paths.dir)
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: FSWatcher | undefined
  try {
    watcher = watch(paths.dir, (_event, name) => {
      if (name && String(name) !== "config.json") return
      if (timer) clearTimeout(timer)
      timer = setTimeout(onChange, debounceMs)
    })
  } catch {
    return () => {}
  }
  return () => {
    if (timer) clearTimeout(timer)
    watcher?.close()
  }
}
