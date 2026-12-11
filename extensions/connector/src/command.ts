import type { PackageCommandContext } from "@amira/api"

/** `amira connector ...` (owned by the hub/CLI/TUI builder). Placeholder until that work lands. */
export default function (ctx: PackageCommandContext): number {
  ctx.stderr("amira connector: not implemented yet\n")
  return 1
}
