/** Opening a link and copying text, through the platform's own commands (N2 would replace this). */
import type { RunCommandOptions, RunCommandResult } from "@amira/api"

type Run = (argv: string[], options: RunCommandOptions) => Promise<RunCommandResult>

const options = (signal?: AbortSignal, stdin?: string): RunCommandOptions => ({
  cwd: process.cwd(),
  timeoutMs: 10_000,
  signal: signal ?? new AbortController().signal,
  ...(stdin !== undefined ? { stdin } : {}),
})

export function openUrlArgv(url: string, platform = process.platform): string[] {
  if (!/^https?:\/\//i.test(url)) throw new Error("Only http(s) links can be opened")
  // No shell: cmd.exe would split the link at & and ^.
  if (platform === "win32") return ["rundll32.exe", "url.dll,FileProtocolHandler", url]
  if (platform === "darwin") return ["open", url]
  return ["xdg-open", url]
}

export async function openUrl(run: Run, url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const result = await run(openUrlArgv(url), options(signal))
    return result.exitCode === 0
  } catch {
    return false
  }
}

export function copyArgvCandidates(platform = process.platform, env = process.env): string[][] {
  if (platform === "win32") return [["clip.exe"]]
  if (platform === "darwin") return [["pbcopy"]]
  return env.WAYLAND_DISPLAY
    ? [["wl-copy"], ["xclip", "-selection", "clipboard"]]
    : [["xclip", "-selection", "clipboard"], ["wl-copy"]]
}

export async function copyText(run: Run, text: string, signal?: AbortSignal): Promise<boolean> {
  for (const argv of copyArgvCandidates()) {
    try {
      const result = await run(argv, options(signal, text))
      if (result.exitCode === 0) return true
    } catch {}
  }
  return false
}
