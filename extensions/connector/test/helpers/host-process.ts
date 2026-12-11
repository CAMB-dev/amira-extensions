import {
  type HostProcessService,
  installHostProcess,
  type OpenPipeOptions,
  type PipeProcess,
} from "@amira/api"
import { openPipe } from "@amira/proc"

let installed = false

/**
 * Inside Amira the host installs its process service before loading packages; tests that start
 * real children install the same openPipe (Amira's @amira/proc, as host/src/pipes.ts does).
 */
export function installTestHostProcess(): void {
  if (installed) return
  installed = true
  const unavailable = () => {
    throw new Error("not available in connector tests")
  }
  installHostProcess({
    openPipe(argv: string[], options: OpenPipeOptions): PipeProcess {
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(options.env ?? process.env)) if (typeof v === "string") env[k] = v
      return openPipe({ argv, cwd: options.cwd, env }, (e) => {
        try {
          options.onEvent(e)
        } catch {}
      })
    },
    runCommand: unavailable,
    prepareCommand: unavailable,
    warmUpCommands: () => {},
    isStandbyGoneError: () => false,
    backgroundJobs: undefined as unknown as HostProcessService["backgroundJobs"],
  } as HostProcessService)
}
