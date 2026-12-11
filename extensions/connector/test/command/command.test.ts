import { expect, test } from "bun:test"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import type { PackageCommandContext } from "@amira/api"
import connectorCommand, {
  type CommandDeps,
  installCrashHandlers,
  runConnectorCommand,
} from "../../src/command.ts"
import { Hub } from "../../src/hub/daemon.ts"
import { paths, readConfig, readCredentialsFile, writeConfig } from "../../src/hub/store.ts"
import type { LarkAppCheck, LarkSetupDeps, RegistrationPoll } from "../../src/ui/lark-deps.ts"
import { APP_ID, APP_SECRET, configure, hubOptions, sandbox } from "../hub/helpers.ts"

function context(h: { home: string; cwd: string }, argv: string[], stdin = "") {
  let out = ""
  let err = ""
  const ctx: PackageCommandContext = {
    apiVersion: "0.1.73",
    argv,
    cwd: h.cwd,
    home: h.home,
    amiraArgv: ["amira-test"],
    runCommand: async () => ({
      output: "",
      truncated: false,
      exitCode: 0,
      signalCode: null,
      timedOut: false,
      aborted: false,
      closed: true,
      settled: true,
      contained: true,
    }),
    stdin: new Response(stdin).body!,
    stdout: (t) => {
      out += t
    },
    stderr: (t) => {
      err += t
    },
  }
  return { ctx, out: () => out, err: () => err }
}

function fakeLark(over: Partial<{ check: LarkAppCheck; poll: RegistrationPoll }> = {}) {
  const calls: string[] = []
  const deps: LarkSetupDeps = {
    async beginRegistration(opts) {
      calls.push(`begin ${opts.brand} collect=${opts.collectGroupMessages}`)
      return {
        deviceCode: "dev",
        userCode: "ABCD-EFGH",
        url: "https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH",
        expiresAt: Date.now() + 3600_000,
        intervalMs: 5,
      }
    },
    async waitForRegistration(_start, opts) {
      opts.onTick?.({ state: "pending" })
      return (
        over.poll ?? { state: "done", appId: APP_ID, appSecret: APP_SECRET, brand: "feishu", openId: "ou_me" }
      )
    },
    async checkLarkApp(creds) {
      calls.push(`check ${creds.appId}`)
      return over.check ?? { ok: true, bot: { openId: "ou_bot", name: "Amira" } }
    },
    renderQr: () => ({ style: "halfblock", lines: ["█▀▀█", "█▄▄█"], cols: 4, rows: 2, version: 5 }),
  }
  return { deps, calls }
}

const alive = async (pid: number) =>
  pid === process.pid
    ? ({ kind: "alive", identity: `test:${process.pid}` } as const)
    : ({ kind: "dead" } as const)

/** A spawn that starts the hub in this process (the real one spawns `amira connector serve --detached`). */
function inProcessHubs(home: string) {
  const hubs: Hub[] = []
  const deps: CommandDeps = {
    probe: alive,
    pollMs: 20,
    startTimeoutMs: 5000,
    env: {},
    spawn: (argv) => {
      expect(argv).toEqual(["amira-test", "connector", "serve", "--detached"])
      const hub = new Hub(hubOptions(home).options)
      hubs.push(hub)
      void hub.start().catch(() => {})
    },
  }
  return {
    deps,
    hubs,
    async stopAll() {
      for (const hub of hubs) await hub.stop()
    },
  }
}

test("help, unknown commands and bad options", async () => {
  const h = sandbox()
  try {
    const help = context(h, ["--help"])
    expect(await runConnectorCommand(help.ctx)).toBe(0)
    expect(help.out()).toContain("amira connector <command>")
    expect(help.out()).toContain("Exit codes: 0 ok, 1 error, 2 usage, 3 hub already running, 4 not set up.")
    const unknown = context(h, ["frobnicate", "--json"])
    expect(await runConnectorCommand(unknown.ctx)).toBe(2)
    expect(JSON.parse(unknown.out())).toMatchObject({ exitCode: 2 })
    const wrongFlag = context(h, ["status", "--approver"])
    expect(await runConnectorCommand(wrongFlag.ctx)).toBe(2)
    expect(wrongFlag.err()).toContain("--approver is not an option for status")
    expect(typeof connectorCommand).toBe("function")
  } finally {
    h.cleanup()
  }
})

test("status and start before setup exit 4", async () => {
  const h = sandbox()
  try {
    const status = context(h, ["status", "--json"])
    expect(await runConnectorCommand(status.ctx, { probe: alive })).toBe(4)
    expect(JSON.parse(status.out())).toMatchObject({ running: false, config: { configured: false } })
    const start = context(h, ["start"])
    expect(await runConnectorCommand(start.ctx, { probe: alive })).toBe(4)
    expect(start.err()).toContain("not set up")
  } finally {
    h.cleanup()
  }
})

test("setup --existing reads the secret from stdin, checks it, saves, and never prints it", async () => {
  const h = sandbox()
  try {
    const lark = fakeLark()
    const c = context(
      h,
      [
        "setup",
        "--existing",
        "--app-id",
        APP_ID,
        "--app-secret-stdin",
        "--group-policy",
        "mention-only",
        "--no-start",
        "--json",
      ],
      `${APP_SECRET}\n`,
    )
    expect(await runConnectorCommand(c.ctx, { lark: async () => lark.deps, probe: alive })).toBe(0)
    const result = JSON.parse(c.out())
    expect(result).toMatchObject({
      appId: "cli_012…",
      brand: "feishu",
      bot: { name: "Amira", openId: "ou_bot" },
      groupPolicy: "mention-only",
      exposure: "summary",
      started: false,
    })
    expect(c.out() + c.err()).not.toContain(APP_SECRET)
    expect(readCredentialsFile(h.home).lark).toEqual({
      appId: APP_ID,
      appSecret: APP_SECRET,
      brand: "feishu",
    })
    const config = readConfig(h.home)!
    expect(config.platforms.lark).toMatchObject({
      enabled: true,
      appId: APP_ID,
      botName: "Amira",
      botOpenId: "ou_bot",
    })
    expect(config.defaults.group).toEqual({ mode: "respond", who: "all", trigger: "mention" })
    expect(config.defaults.cwd).toBe(h.cwd)
    expect(JSON.stringify(config)).not.toContain(APP_SECRET)
  } finally {
    h.cleanup()
  }
})

test("setup --existing with rejected credentials fails and keeps the config untouched", async () => {
  const h = sandbox()
  try {
    const lark = fakeLark({
      check: { ok: false, reason: "auth", message: "The App ID or App Secret was rejected", consoleUrl: "x" },
    })
    const c = context(
      h,
      ["setup", "--existing", "--app-id", APP_ID, "--app-secret-stdin", "--no-start"],
      "bad",
    )
    expect(await runConnectorCommand(c.ctx, { lark: async () => lark.deps, probe: alive })).toBe(1)
    expect(c.err()).toContain("rejected")
    expect(readConfig(h.home)).toBeUndefined()
    const missing = context(h, ["setup", "--existing", "--app-id", APP_ID])
    expect(await runConnectorCommand(missing.ctx, { lark: async () => lark.deps })).toBe(2)
  } finally {
    h.cleanup()
  }
})

test("setup by QR prints the code and the link on a TTY; --no-qr prints only the link", async () => {
  const h = sandbox()
  try {
    const lark = fakeLark()
    const tty = context(h, ["setup", "--no-start", "--no-collect-group"])
    expect(
      await runConnectorCommand(tty.ctx, { lark: async () => lark.deps, isTTY: true, probe: alive }),
    ).toBe(0)
    expect(tty.out()).toContain("█▀▀█\n█▄▄█")
    expect(tty.out()).toContain("Open: https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH")
    expect(tty.out()).toContain("Code: ABCD-EFGH")
    expect(tty.out()).toContain("Waiting for the scan")
    expect(lark.calls[0]).toBe("begin feishu collect=false")
    expect(tty.out()).not.toContain(APP_SECRET)
    expect(readConfig(h.home)!.platforms.lark!.collectGroupMessages).toBe(false)

    const plain = context(h, ["setup", "--no-start", "--no-qr"])
    expect(
      await runConnectorCommand(plain.ctx, { lark: async () => lark.deps, isTTY: true, probe: alive }),
    ).toBe(0)
    expect(plain.out()).not.toContain("█")
    expect(plain.out()).toContain("Open: https://open.feishu.cn")
    const pipe = context(h, ["setup", "--no-start"])
    expect(
      await runConnectorCommand(pipe.ctx, { lark: async () => lark.deps, isTTY: false, probe: alive }),
    ).toBe(0)
    expect(pipe.out()).not.toContain("█")
  } finally {
    h.cleanup()
  }
})

test("setup by QR: an expired code fails with exit 1 and writes nothing", async () => {
  const h = sandbox()
  try {
    const lark = fakeLark({ poll: { state: "expired" } })
    const c = context(h, ["setup", "--no-start"])
    expect(await runConnectorCommand(c.ctx, { lark: async () => lark.deps, isTTY: false })).toBe(1)
    expect(c.err()).toContain("expired")
    expect(existsSync(paths(h.home).credentials)).toBe(false)
  } finally {
    h.cleanup()
  }
})

test("setup starts the hub and prints an owner claim code; start again exits 3; stop stops it", async () => {
  const h = sandbox()
  const hubs = inProcessHubs(h.home)
  try {
    const lark = fakeLark()
    const setup = context(
      h,
      ["setup", "--existing", "--app-id", APP_ID, "--app-secret-stdin", "--json"],
      APP_SECRET,
    )
    expect(await runConnectorCommand(setup.ctx, { ...hubs.deps, lark: async () => lark.deps })).toBe(0)
    const result = JSON.parse(setup.out())
    expect(result.started).toBe(true)
    expect(result.claim.code).toMatch(/^\d{6}-\d{2}$/)

    const again = context(h, ["start"])
    expect(await runConnectorCommand(again.ctx, hubs.deps)).toBe(3)
    expect(again.err()).toContain("already running")

    const status = context(h, ["status"])
    expect(await runConnectorCommand(status.ctx, hubs.deps)).toBe(0)
    expect(status.out()).toContain("hub: running")
    expect(status.out()).toContain("bot Amira")

    const stop = context(h, ["stop", "--json"])
    expect(await runConnectorCommand(stop.ctx, hubs.deps)).toBe(0)
    expect(JSON.parse(stop.out())).toEqual({ wasRunning: true, killed: false })
    const stopped = context(h, ["status"])
    expect(await runConnectorCommand(stopped.ctx, hubs.deps)).toBe(0)
    expect(stopped.out()).toContain("hub: stopped")
    const stopAgain = context(h, ["stop"])
    expect(await runConnectorCommand(stopAgain.ctx, hubs.deps)).toBe(0)
    expect(stopAgain.out()).toBe("Hub was not running.\n")
  } finally {
    await hubs.stopAll()
    h.cleanup()
  }
})

test("allow / deny / approvers edit config.json directly when the hub is down", async () => {
  const h = sandbox()
  try {
    configure(h.home, h.cwd)
    expect(await runConnectorCommand(context(h, ["allow", "lark:ou_bob", "--approver"]).ctx)).toBe(0)
    expect(readConfig(h.home)).toMatchObject({ allowFrom: ["lark:ou_bob"], approvers: ["lark:ou_bob"] })
    expect(await runConnectorCommand(context(h, ["approvers", "remove", "lark:ou_bob"]).ctx)).toBe(0)
    expect(readConfig(h.home)).toMatchObject({ allowFrom: ["lark:ou_bob"], approvers: [] })
    expect(await runConnectorCommand(context(h, ["approvers", "add", "lark:ou_eve"]).ctx)).toBe(0)
    expect(readConfig(h.home)).toMatchObject({
      allowFrom: ["lark:ou_bob", "lark:ou_eve"],
      approvers: ["lark:ou_eve"],
    })
    expect(await runConnectorCommand(context(h, ["deny", "lark:ou_eve"]).ctx)).toBe(0)
    expect(readConfig(h.home)).toMatchObject({ allowFrom: ["lark:ou_bob"], approvers: [] })
    const bad = context(h, ["allow", "bob"])
    expect(await runConnectorCommand(bad.ctx)).toBe(2)
  } finally {
    h.cleanup()
  }
})

test("deny revokes the owner too", async () => {
  const h = sandbox()
  try {
    configure(h.home, h.cwd, (c) => {
      c.owner = "lark:ou_owner"
      c.allowFrom = ["lark:ou_owner", "lark:ou_bob"]
      c.approvers = []
    })
    expect(await runConnectorCommand(context(h, ["deny", "lark:ou_owner"]).ctx)).toBe(0)
    const config = readConfig(h.home)!
    expect(config.owner).toBeUndefined()
    expect(config.allowFrom).toEqual(["lark:ou_bob"])
    // Denying someone else leaves the owner alone.
    configure(h.home, h.cwd, (c) => {
      c.owner = "lark:ou_owner"
      c.allowFrom = ["lark:ou_owner", "lark:ou_bob"]
    })
    expect(await runConnectorCommand(context(h, ["deny", "lark:ou_bob"]).ctx)).toBe(0)
    expect(readConfig(h.home)!.owner).toBe("lark:ou_owner")
  } finally {
    h.cleanup()
  }
})

test("crash handlers: an uncaught exception stops the hub, an unhandled rejection is logged", () => {
  const listeners = new Map<string, (value: unknown) => void>()
  const proc = {
    on: (event: string, fn: (value: unknown) => void) => listeners.set(event, fn),
    off: (event: string) => listeners.delete(event),
  } as unknown as Parameters<typeof installCrashHandlers>[1]
  const logged: string[] = []
  const stops: string[] = []
  const hub = {
    log: { error: (_scope: string, msg: string) => void logged.push(msg) },
    stop: async (reason?: string) => void stops.push(reason ?? ""),
  }
  const remove = installCrashHandlers(hub, proc)
  listeners.get("unhandledRejection")!(new Error("EBUSY: hub.lock"))
  expect(logged).toEqual(["unhandled rejection"])
  expect(stops).toEqual([])
  listeners.get("uncaughtException")!(new Error("boom"))
  expect(logged).toEqual(["unhandled rejection", "uncaught error"])
  expect(stops).toEqual(["uncaught error"])
  remove()
  expect(listeners.size).toBe(0)
})

test("with the hub running, edits go through config.patch and pairing/claim/threads use IPC", async () => {
  const h = sandbox()
  configure(h.home, h.cwd, (c) => {
    c.pending = [{ code: "123456", user: "lark:ou_bob", name: "Bob", at: Date.now() }]
  })
  const t = hubOptions(h.home)
  const hub = new Hub(t.options)
  await hub.start()
  try {
    expect(await runConnectorCommand(context(h, ["allow", "lark:ou_zed"]).ctx)).toBe(0)
    expect(t.connectors[0]!.configs.at(-1)!.allowFrom).toContain("lark:ou_zed")

    const list = context(h, ["pair", "list", "--json"])
    expect(await runConnectorCommand(list.ctx)).toBe(0)
    expect(JSON.parse(list.out()).pending).toHaveLength(1)
    const approve = context(h, ["pair", "approve", "123456", "--approver"])
    expect(await runConnectorCommand(approve.ctx)).toBe(0)
    expect(approve.out()).toBe("Approved Bob as approver.\n")
    expect(readConfig(h.home)!.approvers).toContain("lark:ou_bob")
    const unknown = context(h, ["pair", "deny", "999999"])
    expect(await runConnectorCommand(unknown.ctx)).toBe(1)

    const claim = context(h, ["claim", "--json"])
    expect(await runConnectorCommand(claim.ctx)).toBe(0)
    expect(JSON.parse(claim.out()).code).toMatch(/^\d{6}-\d{2}$/)

    const threads = context(h, ["threads", "--json"])
    expect(await runConnectorCommand(threads.ctx)).toBe(0)
    const thread = JSON.parse(threads.out()).threads[0].thread
    expect(await runConnectorCommand(context(h, ["thread", "stop", thread]).ctx)).toBe(0)
    expect(t.connectors[0]!.calls).toEqual([`stop ${thread}`])

    const set = context(h, ["config", "set", "sessions.maxChildren", "6", "--json"])
    expect(await runConnectorCommand(set.ctx)).toBe(0)
    expect(JSON.parse(set.out()).value).toBe(6)
    const get = context(h, ["config", "get", "sessions.maxChildren"])
    expect(await runConnectorCommand(get.ctx)).toBe(0)
    expect(get.out()).toBe("6\n")
    const invalid = context(h, ["config", "set", "sessions.maxChildren", "0"])
    expect(await runConnectorCommand(invalid.ctx)).toBe(2)
  } finally {
    await hub.stop()
    h.cleanup()
  }
})

test("claim and thread commands without a hub fail clearly; pair works offline", async () => {
  const h = sandbox()
  try {
    configure(h.home, h.cwd, (c) => {
      c.pending = [{ code: "654321", user: "lark:ou_amy", at: Date.now() }]
    })
    const claim = context(h, ["claim"])
    expect(await runConnectorCommand(claim.ctx)).toBe(1)
    expect(claim.err()).toContain("not running")
    expect(await runConnectorCommand(context(h, ["pair", "approve", "654321"]).ctx)).toBe(0)
    expect(readConfig(h.home)!.allowFrom).toEqual(["lark:ou_amy"])
    const threads = context(h, ["threads"])
    expect(await runConnectorCommand(threads.ctx)).toBe(0)
    expect(threads.out()).toBe("No threads yet.\n")
  } finally {
    h.cleanup()
  }
})

test("logs prints the last N lines in readable form; test checks the saved credentials", async () => {
  const h = sandbox()
  try {
    configure(h.home, h.cwd)
    for (let i = 0; i < 5; i++)
      appendFileSync(
        paths(h.home).log,
        `${JSON.stringify({ at: 0, level: "info", scope: "hub", msg: `m${i}` })}\n`,
      )
    const logs = context(h, ["logs", "-n", "2"])
    expect(await runConnectorCommand(logs.ctx)).toBe(0)
    expect(logs.out()).toBe(
      "1970-01-01T00:00:00.000Z info  hub: m3\n1970-01-01T00:00:00.000Z info  hub: m4\n",
    )
    const lark = fakeLark()
    const check = context(h, ["test", "--json"])
    expect(await runConnectorCommand(check.ctx, { lark: async () => lark.deps, env: {} })).toBe(0)
    expect(JSON.parse(check.out())).toMatchObject({ ok: true, appId: "cli_012…", source: "file" })
    expect(check.out()).not.toContain(APP_SECRET)
  } finally {
    h.cleanup()
  }
})

test("logs -f follows appended lines until stopped", async () => {
  const h = sandbox()
  try {
    configure(h.home, h.cwd)
    const controller = new AbortController()
    const c = context(h, ["logs", "-f"])
    const running = runConnectorCommand(c.ctx, { pollMs: 10, signal: controller.signal })
    await new Promise((r) => setTimeout(r, 30))
    appendFileSync(
      paths(h.home).log,
      `${JSON.stringify({ at: 0, level: "warn", scope: "x", msg: "late" })}\n`,
    )
    await new Promise((r) => setTimeout(r, 60))
    controller.abort()
    expect(await running).toBe(0)
    expect(c.out()).toContain("warn  x: late")
  } finally {
    h.cleanup()
  }
})

test("an invalid config.json is reported, not echoed", async () => {
  const h = sandbox()
  try {
    configure(h.home, h.cwd)
    const config = readConfig(h.home)!
    writeConfig(h.home, config)
    appendFileSync(paths(h.home).config, "garbage")
    const c = context(h, ["config", "get"])
    expect(await runConnectorCommand(c.ctx)).toBe(1)
    expect(c.err()).toContain("config.json is not valid JSON")
    expect(readFileSync(paths(h.home).config, "utf8")).toContain("garbage")
  } finally {
    h.cleanup()
  }
})
