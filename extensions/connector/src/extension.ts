/**
 * The connector's TUI side (spec §14): `/connector` for setup and management, a status-bar item,
 * and the connector.qr / connector.manage views. The bot connection itself lives in the hub
 * process; this extension never loads the Feishu SDK.
 */
import type { CommandCandidate, CommandContext, ExtensionAPI } from "@amira/api"
import { formatStatus } from "./command.ts"
import { secureDir } from "./hub/store.ts"
import { watchHubFromEnv } from "./sessions/hub-watchdog.ts"
import { ConnectorControl } from "./ui/control.ts"
import { type LarkSetupDeps, loadLarkSetupDeps } from "./ui/lark-deps.ts"
import {
  type Banner,
  createManageView,
  MANAGE_VIEW,
  type ManageData,
  type ManageTab,
} from "./ui/manage-view.ts"
import { createQrView } from "./ui/qr-view.ts"
import { runSetup } from "./ui/setup.ts"
import { createStatusPoller } from "./ui/status-item.ts"
import { isDarkTheme } from "./ui/theme.ts"

export const SETTINGS_FIELDS = [
  {
    key: "showStatusItem",
    label: "Status bar item",
    description: "Show the chat hub's state in the status bar",
    type: "toggle",
    default: true,
  },
  {
    key: "qrStyle",
    label: "QR code style",
    description: "How the scan-to-create code is drawn; link shows only the link",
    type: "choice",
    default: "auto",
    options: [
      { value: "auto", label: "Automatic" },
      { value: "halfblock", label: "Half blocks" },
      { value: "ascii", label: "ASCII" },
      { value: "link", label: "Link only" },
    ],
  },
  {
    key: "qrInvert",
    label: "Invert the QR code",
    description: "For terminals where the light/dark guess is wrong (v in the QR screen)",
    type: "toggle",
    default: false,
  },
] as const

const SUBCOMMANDS: CommandCandidate[] = [
  { value: "setup", description: "Connect a Feishu or Lark bot" },
  { value: "setup feishu", description: "Connect a Feishu bot" },
  { value: "setup lark", description: "Connect a Lark bot" },
  { value: "start", description: "Start the chat hub" },
  { value: "stop", description: "Stop the chat hub" },
  { value: "restart", description: "Restart the chat hub" },
  { value: "status", description: "Show the hub's state" },
  { value: "logs", description: "Open the hub log" },
]

/** What a local harness may swap out: the Feishu setup calls and how the hub is started. */
export interface ConnectorExtensionOverrides {
  lark?: () => Promise<LarkSetupDeps>
  /** The command line that starts `amira` (the hub runs as `<argv> connector serve --detached`). */
  amiraArgv?: string[]
}

export default function connector(api: ExtensionAPI): void {
  connectorExtension(api)
}

export function connectorExtension(api: ExtensionAPI, overrides: ConnectorExtensionOverrides = {}): void {
  if (process.env.AMIRA_CONNECTOR_CHILD) {
    // A chat session run by the hub: nothing to show, but end with the hub.
    watchHubFromEnv()
    return
  }
  if (api.frontend !== "tui") return // print / rpc / server: nothing to show
  const lark = overrides.lark ?? loadLarkSetupDeps

  const settings = api.settings.declare({ fields: SETTINGS_FIELDS })
  const control = new ConnectorControl({
    home: api.home,
    cwd: api.cwd,
    run: (argv, options) => api.runCommand(argv, options),
    ...(overrides.amiraArgv ? { amiraArgv: overrides.amiraArgv } : {}),
    async testDirect() {
      const { readConfig, resolveLarkCredentials } = await import("./hub/store.ts")
      const creds = resolveLarkCredentials(api.home, process.env, readConfig(api.home))
      if (!creds) return { ok: false, message: "No credentials are configured" }
      const check = await (await lark()).checkLarkApp(creds)
      return check.ok
        ? { ok: true, bot: { name: check.bot.name, openId: check.bot.openId } }
        : { ok: false, message: check.message, consoleUrl: check.consoleUrl }
    },
  })
  const poller = createStatusPoller({
    control,
    visible: () => settings.get().showStatusItem,
    requestRender: () => api.requestRender(),
    notify: (text) => api.notify(text),
  })
  api.onUnload(() => poller.stop())
  api.registerStatusItem(poller.item)
  api.registerView(createQrView())
  api.registerView(createManageView())

  const openView =
    (ctx: CommandContext | undefined) => (view: Parameters<NonNullable<CommandContext["openView"]>>[0]) =>
      ctx?.openView?.(view) ?? api.openView?.(view) ?? false

  async function openManage(ctx: CommandContext | undefined, tab: ManageTab = "overview", banner?: Banner) {
    const snap = await control.snapshot()
    const data: ManageData = {
      snap,
      tab,
      selected: {},
      logs: [],
      warnOnly: false,
      cwd: api.cwd,
      control,
      cursor: 0,
      // Without an owner, say how to get one: start the hub, then DM it a claim code (o).
      ...(banner
        ? { banner }
        : snap.configured && !snap.config?.owner && !snap.running
          ? { banner: { kind: "start" as const } }
          : {}),
      onAccess: () => void poller.refresh(),
      onResetup: () => void setup(ctx),
    }
    if (
      !openView(ctx)({
        kind: MANAGE_VIEW,
        data,
        placement: "fullscreen",
        state: { activeTabs: { tabs: tab } },
      })
    )
      api.notify("Connector: cannot open the manager while another screen is open", "warning")
    void poller.refresh()
  }

  async function setup(ctx: CommandContext | undefined, brand?: "feishu" | "lark") {
    const values = settings.get()
    const result = await runSetup({
      ui: ctx?.ui ?? api.ui,
      openView: openView(ctx),
      print: (text, level) =>
        ctx
          ? ctx.print(text, level)
          : api.notify(text, level === "error" ? "error" : level === "warning" ? "warning" : "info"),
      home: api.home,
      cwd: api.cwd,
      run: (argv, options) => api.runCommand(argv, options),
      lark,
      control,
      secure: () => secureDir(api.home, (argv, options) => api.runCommand(argv, options)),
      openManage: (banner) => void openManage(ctx, "overview", banner),
      qr: {
        style: values.qrStyle,
        invert: values.qrInvert,
        dark: isDarkTheme(api.settings.tui),
        asciiOnly: process.env.TERM === "dumb",
      },
      ...(brand ? { brand } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    })
    void poller.refresh()
    return result
  }

  api.registerCommand({
    name: "connector",
    description: "Use Amira from Feishu / Lark: set up the bot and manage the chat hub",
    args: {
      hint: "[setup|start|stop|status|logs|pair <code>]",
      complete: () => {
        const pending = poller.latest()?.pending ?? []
        return [
          ...SUBCOMMANDS,
          ...pending.map((p) => ({ value: `pair ${p.code}`, description: `Approve ${p.name ?? p.user}` })),
        ]
      },
    },
    async run(args, ctx) {
      const [sub = "", ...rest] = args.split(/\s+/).filter(Boolean)
      switch (sub) {
        case "": {
          const snap = await control.snapshot()
          if (!snap.configured || !snap.hasCredentials) await setup(ctx)
          else await openManage(ctx)
          return
        }
        case "setup": {
          const brand = rest[0]
          if (brand && brand !== "feishu" && brand !== "lark")
            throw new Error("Use /connector setup [feishu|lark]")
          await setup(ctx, brand as "feishu" | "lark" | undefined)
          return
        }
        case "start": {
          ctx.print("Starting the chat hub…")
          ctx.print(formatStatus(await control.start()).trimEnd())
          break
        }
        case "stop": {
          const result = await control.stop()
          ctx.print(result.wasRunning ? "Chat hub stopped." : "The chat hub was not running.")
          break
        }
        case "restart": {
          ctx.print(formatStatus(await control.restart()).trimEnd())
          break
        }
        case "status": {
          const snap = await control.snapshot()
          if (snap.status) ctx.print(formatStatus(snap.status).trimEnd())
          else if (!snap.configured) ctx.print("Not set up yet: run /connector to connect Feishu or Lark.")
          else
            ctx.print(
              `Chat hub stopped${snap.info?.lastError ? ` (last error: ${snap.info.lastError})` : ""}. /connector start starts it.`,
            )
          break
        }
        case "logs":
          await openManage(ctx, "logs")
          return
        case "pair": {
          const code = rest[0]
          if (!code) throw new Error("Use /connector pair <code>")
          const result = await control.approvePair(code, rest[1] === "approver")
          ctx.print(`Approved ${result.name ?? result.user}: they can now use Amira in chat.`)
          break
        }
        default:
          throw new Error(
            `Unknown subcommand ${sub}. Use /connector [setup|start|stop|status|logs|pair <code>]`,
          )
      }
      void poller.refresh()
    },
  })
}
