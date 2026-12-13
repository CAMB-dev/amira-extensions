// Resolve and load host code only after offline.ts has isolated homes, cwd and network.
import { type HostModule, hostDescribe, loadHostModule, requireHostModule } from "./amira-source.ts"

type WaitFor = (check: () => boolean, what: string, timeoutMs?: number) => Promise<void>
interface TestTerminal {
  write(data: string): void
  send(data: string): void
}
interface TestScreen {
  lines: string[]
  scrollback: string[]
  write(data: string): void
}
interface FrontendHost {
  ai: typeof import("@amira/ai")
  core: typeof import("@amira/core")
  host: typeof import("@amira/host")
  app: { runInteractive(options: Record<string, unknown>): Promise<number> }
  files: { fileList(list: () => Promise<string[]>): unknown }
  builtin: {
    writeTool: import("@amira/api").ToolDefinition
    applyPatchTool: import("@amira/api").ToolDefinition
  }
  harness: { noProbe(): Promise<unknown>; paste(text: string): string; waitFor: WaitFor }
  kit: { FakeTerminal: new (cols: number, rows: number) => TestTerminal }
  screen: { VirtualScreen: new (cols: number, rows: number) => TestScreen }
  extension: typeof import("../src/index.ts")
  store: typeof import("../src/store.ts")
}

async function loadFrontend(): Promise<HostModule<FrontendHost>> {
  const [ai, core, host, app, files, builtin, patch, harness, kit, screen] = await Promise.all([
    loadHostModule<FrontendHost["ai"]>("packages/ai/src/index.ts", ["createAi", "createMockDialect"]),
    loadHostModule<FrontendHost["core"]>("packages/core/src/index.ts", [
      "Agent",
      "EventBus",
      "InterceptorRegistry",
      "SessionStore",
      "ToolRegistry",
    ]),
    loadHostModule<FrontendHost["host"]>("packages/host/src/index.ts", [
      "AgentTree",
      "CommandHost",
      "ExtensionHost",
    ]),
    loadHostModule<FrontendHost["app"]>("packages/tui/src/app.ts", ["runInteractive"]),
    loadHostModule<FrontendHost["files"]>("packages/tui/src/file-index.ts", ["fileList"]),
    loadHostModule<Pick<FrontendHost["builtin"], "writeTool">>("extensions/builtin-tools/src/write.ts", [
      "writeTool",
    ]),
    loadHostModule<Pick<FrontendHost["builtin"], "applyPatchTool">>(
      "extensions/builtin-tools/src/apply-patch.ts",
      ["applyPatchTool"],
    ),
    loadHostModule<FrontendHost["harness"]>("packages/tui/test/app-harness.ts", [
      "noProbe",
      "paste",
      "waitFor",
    ]),
    loadHostModule<FrontendHost["kit"]>("packages/tui-kit/src/index.ts", ["FakeTerminal"]),
    loadHostModule<FrontendHost["screen"]>("packages/tui-kit/test/screen.ts", ["VirtualScreen"]),
  ])
  const missing = [ai, core, host, app, files, builtin, patch, harness, kit, screen].find(
    (entry) => entry.module === undefined,
  )
  if (missing) return { reason: missing.reason! }
  // A source override need not imply that this extension's development links exist.
  try {
    await import("@amira/api")
  } catch {
    return {
      reason:
        "The extension's @amira/api development link is unavailable. Run bun run link-amira <checkout>.",
    }
  }
  // Do not turn extension import/programming errors into a misleading host-availability skip.
  const [extension, store] = await Promise.all([import("../src/index.ts"), import("../src/store.ts")])
  return {
    module: {
      ai: requireHostModule(ai),
      core: requireHostModule(core),
      host: requireHostModule(host),
      app: requireHostModule(app),
      files: requireHostModule(files),
      builtin: { ...requireHostModule(builtin), ...requireHostModule(patch) },
      harness: requireHostModule(harness),
      kit: requireHostModule(kit),
      screen: requireHostModule(screen),
      extension,
      store,
    },
  }
}

const frontendHost = await loadFrontend()
export const requireFrontendHost = () => requireHostModule(frontendHost)
export const waitFor: WaitFor = (check, what, timeoutMs) =>
  requireFrontendHost().harness.waitFor(check, what, timeoutMs)
export function frontendSuite(name: string, register: () => void): void {
  hostDescribe(name, frontendHost, register)
}
