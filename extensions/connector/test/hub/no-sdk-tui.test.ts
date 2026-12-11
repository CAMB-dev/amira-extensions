// Spec §1.1: the TUI extension and the CLI entry must not load the Feishu adapter (and with it
// @larksuiteoapi/node-sdk) when they are imported. Only the hub loads it, through a lazy import in
// wiring.ts. Walk the *static* imports from both entries.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const SRC = path.resolve(import.meta.dir, "../../src")

function staticImports(file: string): string[] {
  const text = readFileSync(file, "utf8")
  const out: string[] = []
  for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s(?!type\s)[^"'`;]*?from\s*["']([^"']+)["']/g))
    out.push(m[1]!)
  for (const m of text.matchAll(/(?:^|\n)\s*import\s+["']([^"']+)["']/g)) out.push(m[1]!)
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
    for (const spec of staticImports(f)) {
      if (spec.startsWith(".")) todo.push(path.resolve(path.dirname(f), spec))
      else packages.add(spec)
    }
  }
  return { files: [...files], packages: [...packages] }
}

for (const entry of ["extension.ts", "command.ts"]) {
  test(`${entry} does not statically load the lark adapter or the SDK`, () => {
    const c = closure(path.join(SRC, entry))
    const rel = c.files.map((f) => path.relative(SRC, f).replaceAll("\\", "/"))
    expect(rel).toContain("hub/wiring.ts")
    expect(rel.filter((f) => f.startsWith("adapters/lark/") || f.startsWith("sessions/"))).toEqual([])
    expect(c.packages.filter((p) => p.includes("larksuite"))).toEqual([])
  })
}
