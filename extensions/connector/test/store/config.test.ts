import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import {
  applyPatch,
  ConfigError,
  FileConfigSource,
  memoryConfigSource,
  patchConfig,
  readConfig,
  updateConfig,
  writeConfig,
} from "../../src/store/config.ts"
import { connectorPaths } from "../../src/store/paths.ts"
import { defaultConfig, POLICY_PRESETS, presetOf, validateConfig } from "../../src/store/schema.ts"
import { sandbox, testConfig } from "../helpers/fixtures.ts"

let box: ReturnType<typeof sandbox>
afterEach(() => box?.cleanup())

describe("schema", () => {
  test("defaults are valid and match the spec", () => {
    const c = defaultConfig("/w")
    expect(validateConfig(c).ok).toBe(true)
    expect(c.defaults.group).toEqual(POLICY_PRESETS["allowlist-mention"])
    expect(c.defaults.dm).toEqual({ mode: "respond", who: "allowlist", trigger: "any" })
    expect(c.defaults.exposure).toBe("summary")
    expect(c.sessions).toEqual({ maxChildren: 4, idleMinutes: 15, approvalTimeoutMinutes: 30 })
  })

  test("reports every problem", () => {
    const bad = {
      ...defaultConfig("relative/path"),
      allowFrom: ["nope"],
      platforms: { lark: { enabled: true, appId: "cli_x", brand: "x", collectGroupMessages: "yes" } },
      sessions: { maxChildren: 0, idleMinutes: 15, approvalTimeoutMinutes: 30 },
    }
    const r = validateConfig(bad)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join("\n")).toContain("defaults.cwd")
    expect(r.errors.join("\n")).toContain("allowFrom[0]")
    expect(r.errors.join("\n")).toContain("appId")
    expect(r.errors.join("\n")).toContain("brand")
    expect(r.errors.join("\n")).toContain("collectGroupMessages")
    expect(r.errors.join("\n")).toContain("maxChildren")
  })

  test("accepts Windows paths and presets map back", () => {
    expect(validateConfig(defaultConfig("D:\\dev\\proj")).ok).toBe(true)
    expect(presetOf(POLICY_PRESETS.allowlist)).toBe("allowlist")
    expect(presetOf({ mode: "record", who: "all", trigger: "any" })).toBe("record-only")
  })
})

describe("applyPatch", () => {
  test("deep merges objects, replaces arrays, null deletes", () => {
    const c = testConfig("/w", (x) => {
      x.chats["fake:ws:g"] = { name: "G", cwd: "/a" }
    })
    const next = applyPatch(c, {
      defaults: { exposure: "full" },
      allowFrom: ["fake:x"],
      chats: { "fake:ws:g": { cwd: "/b" } },
      owner: null as unknown as undefined,
    })
    expect(next.defaults.exposure).toBe("full")
    expect(next.defaults.cwd).toBe("/w")
    expect(next.allowFrom).toEqual(["fake:x"])
    expect(next.chats["fake:ws:g"]).toEqual({ name: "G", cwd: "/b" })
    expect(next.owner).toBeUndefined()
    expect(c.defaults.exposure).toBe("summary") // the input is not changed
    expect(applyPatch(c, { rev: 99, version: 2 } as never).rev).toBe(c.rev)
  })
})

describe("config.json", () => {
  test("write bumps rev, files are private and written atomically", () => {
    box = sandbox()
    expect(readConfig(box.home)).toBeUndefined()
    const first = writeConfig(box.home, defaultConfig(box.cwd))
    expect(first.rev).toBe(1)
    const second = writeConfig(box.home, { ...first, defaults: { ...first.defaults, exposure: "full" } })
    expect(second.rev).toBe(2)
    expect(readConfig(box.home)?.defaults.exposure).toBe("full")
    const paths = connectorPaths(box.home)
    expect(readdirSync(paths.dir).filter((f) => f.endsWith(".tmp"))).toEqual([])
    if (process.platform !== "win32") {
      expect(statSync(paths.config).mode & 0o777).toBe(0o600)
      expect(statSync(paths.dir).mode & 0o777).toBe(0o700)
    }
  })

  test("refuses invalid configs and reports a broken file", () => {
    box = sandbox()
    expect(() => writeConfig(box.home, { ...defaultConfig(box.cwd), allowFrom: ["x"] })).toThrow(ConfigError)
    writeConfig(box.home, defaultConfig(box.cwd))
    writeFileSync(connectorPaths(box.home).config, "{ not json")
    expect(() => readConfig(box.home)).toThrow(/cannot be read/)
  })

  test("patch with a stale rev is a conflict", () => {
    box = sandbox()
    const c = writeConfig(box.home, defaultConfig(box.cwd))
    const next = patchConfig(box.home, c.rev, { defaults: { exposure: "link-only" } })
    expect(next.rev).toBe(c.rev + 1)
    try {
      patchConfig(box.home, c.rev, { defaults: { exposure: "full" } })
      throw new Error("expected a conflict")
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      expect((error as ConfigError).code).toBe("conflict")
    }
    expect(readConfig(box.home)?.defaults.exposure).toBe("link-only")
  })

  test("update and the file source keep the latest file", () => {
    box = sandbox()
    writeConfig(box.home, defaultConfig(box.cwd))
    const source = new FileConfigSource(box.home)
    updateConfig(box.home, (d) => {
      d.allowFrom.push("fake:elsewhere")
    })
    source.update((d) => {
      d.approvers.push("fake:a")
    })
    const disk = readConfig(box.home)!
    expect(disk.allowFrom).toEqual(["fake:elsewhere"]) // not clobbered by the cached copy
    expect(disk.approvers).toEqual(["fake:a"])
    expect(source.current().rev).toBe(disk.rev)
    writeFileSync(connectorPaths(box.home).config, "{}")
    expect(() => source.reload()).toThrow()
    expect(source.current().approvers).toEqual(["fake:a"]) // keeps the last good config
    expect(existsSync(connectorPaths(box.home).config)).toBe(true)
    expect(readFileSync(connectorPaths(box.home).config, "utf8")).toBe("{}")
  })

  test("memory source validates updates", () => {
    const s = memoryConfigSource(testConfig("/w"))
    s.update((d) => {
      d.allowFrom.push("fake:z")
    })
    expect(s.current().rev).toBe(2)
    expect(() =>
      s.update((d) => {
        d.allowFrom.push("bad")
      }),
    ).toThrow(ConfigError)
  })
})
