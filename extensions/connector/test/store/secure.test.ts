import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs"
import path from "node:path"
import { readJsonFile, writeFileAtomic, writeJsonAtomic } from "../../src/store/atomic.ts"
import { chatLogFile, connectorPaths } from "../../src/store/paths.ts"
import { ensurePrivateDir, type RunProgram, secureDir, secureFile } from "../../src/store/secure.ts"
import { sandbox } from "../helpers/fixtures.ts"

let box: ReturnType<typeof sandbox>
afterEach(() => box?.cleanup())

describe("secure", () => {
  test("Windows: the directory ACL is reset to the current user, inherited by files", async () => {
    box = sandbox()
    const calls: string[][] = []
    const run: RunProgram = async (argv) => {
      calls.push(argv)
      return { exitCode: 0, output: "" }
    }
    const dir = path.join(box.home, "connector")
    expect(
      await secureDir(dir, { platform: "win32", env: { USERNAME: "me", USERDOMAIN: "PC" }, run }),
    ).toBeUndefined()
    expect(calls[0]).toEqual(["icacls", dir, "/inheritance:r", "/grant:r", "PC\\me:(OI)(CI)F"])
    expect(await secureFile(path.join(dir, "x"), { platform: "win32", env: {}, run })).toContain("USERNAME")
  })

  test("POSIX needs no icacls", async () => {
    box = sandbox()
    const run: RunProgram = async () => {
      throw new Error("must not run")
    }
    expect(await secureDir(path.join(box.home, "c"), { platform: "linux", run })).toBeUndefined()
  })

  test("a symlinked directory is refused", () => {
    box = sandbox()
    const target = path.join(box.root, "elsewhere")
    mkdirSync(target)
    const link = path.join(box.home, "connector")
    try {
      symlinkSync(target, link, "junction")
    } catch {
      return // no rights to create links here
    }
    expect(() => ensurePrivateDir(link)).toThrow(/symlink/)
  })

  test("atomic writes leave no temporary files", () => {
    box = sandbox()
    const file = path.join(box.home, "a.json")
    for (let i = 0; i < 5; i++) writeJsonAtomic(file, { i })
    expect(readJsonFile(file)).toEqual({ i: 4 })
    writeFileAtomic(file, "plain")
    expect(readFileSync(file, "utf8")).toBe("plain")
    expect(readdirSync(box.home)).toEqual(["a.json"])
    expect(readJsonFile(path.join(box.home, "missing.json"))).toBeUndefined()
  })

  test("paths", () => {
    const p = connectorPaths("/h")
    expect(p.dir).toBe(path.join("/h", "connector"))
    expect(path.basename(chatLogFile("/h", "fake:ws:g"))).toMatch(/^[0-9a-f]{16}\.jsonl$/)
    expect(chatLogFile("/h", "a")).not.toBe(chatLogFile("/h", "b"))
  })
})
