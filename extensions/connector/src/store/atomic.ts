import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { privateFileMode } from "./secure.ts"

/**
 * Writes a private file (0600) atomically: a temporary file next to it, then rename. Readers
 * never see a half-written file. Windows can refuse the rename briefly while another process
 * reads the target, so it is retried a few times.
 */
export function writeFileAtomic(file: string, data: string): void {
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error(`${file} must not be a symlink`)
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: "wx" })
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, file)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error
        Bun.sleepSync(20 * (attempt + 1))
      }
    }
    privateFileMode(file)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

/** Parsed JSON, or undefined when the file does not exist. Throws on a symlink or bad JSON. */
export function readJsonFile(file: string): unknown {
  if (!existsSync(file)) return undefined
  if (lstatSync(file).isSymbolicLink()) throw new Error(`${file} must not be a symlink`)
  return JSON.parse(readFileSync(file, "utf8"))
}
