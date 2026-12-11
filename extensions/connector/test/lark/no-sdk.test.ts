// register.ts and auth.ts run in the TUI process; they must not pull in @larksuiteoapi/node-sdk
// (spec §1.1: +190 ms / +28 MB). Walk their static and dynamic imports.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const SRC = path.resolve(import.meta.dir, "../../src")

function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8")
  const out: string[] = []
  for (const m of text.matchAll(
    /(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g,
  )) {
    out.push((m[1] ?? m[2] ?? m[3])!)
  }
  return out
}

function closure(entry: string): { files: string[]; packages: string[] } {
  const files = new Set<string>()
  const packages = new Set<string>()
  const todo = [entry]
  while (todo.length) {
    const f = todo.pop()!
    if (files.has(f)) continue
    files.add(f)
    for (const spec of importsOf(f)) {
      if (spec.startsWith(".")) todo.push(path.resolve(path.dirname(f), spec))
      else packages.add(spec)
    }
  }
  return { files: [...files], packages: [...packages] }
}

describe("TUI-side lark modules do not load the SDK", () => {
  for (const name of ["register.ts", "auth.ts"]) {
    test(name, () => {
      const c = closure(path.join(SRC, "adapters/lark", name))
      expect(c.packages.filter((p) => p.includes("larksuite"))).toEqual([])
      expect(c.packages.every((p) => p.startsWith("node:"))).toBe(true)
    })
  }
  test("qr modules only need uqr", () => {
    const c = closure(path.join(SRC, "qr/render.ts"))
    expect(c.packages.sort()).toEqual(["uqr"])
  })
})
