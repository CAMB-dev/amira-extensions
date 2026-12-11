/**
 * First-time setup (spec §14.4): S1 choose the platform → S2 scan a QR code or paste existing
 * credentials (S2b: collect all group messages?) → S3a the connector.qr view, or S3b a card form
 * with a masked secret and "Test connection" → S4 a finish form → save, start the hub, open the
 * manage view with the owner claim banner.
 */
import type {
  FormSpec,
  FrontendView,
  RunCommandOptions,
  RunCommandResult,
  UiApi,
  UiControl,
} from "@amira/api"
import {
  errorMessage,
  freshConfig,
  isDirectory,
  mergePatch,
  readConfig,
  writeConfig,
  writeLarkCredentials,
} from "../hub/store.ts"
import { type ConnectorConfig, POLICY_PRESETS, type PolicyPreset } from "../store/schema.ts"
import type { ConnectorControlApi } from "./control.ts"
import {
  describeCheck,
  type LarkAppCheck,
  type LarkBrand,
  type LarkSetupDeps,
  type QrStyle,
} from "./lark-deps.ts"
import { type Banner, EXPOSURES, GROUP_PRESETS } from "./manage-view.ts"
import { copyText, openUrl } from "./os.ts"
import { brandName, QR_VIEW, type QrViewData } from "./qr-view.ts"

type Run = (argv: string[], options: RunCommandOptions) => Promise<RunCommandResult>

export interface SetupContext {
  ui: UiApi
  openView: (view: FrontendView) => boolean
  print: (text: string, level?: "info" | "warning" | "error") => void
  home: string
  /** Default workspace for chat sessions (the TUI's cwd). */
  cwd: string
  run: Run
  lark: () => Promise<LarkSetupDeps>
  control: ConnectorControlApi
  /** Secures <home>/connector before credentials are written (Windows ACL). */
  secure: () => Promise<void>
  /** Opens the manage view, optionally with a banner. */
  openManage: (banner?: Banner) => void
  qr: { style: "auto" | QrStyle; invert: boolean; dark: boolean; asciiOnly: boolean }
  brand?: LarkBrand
  signal?: AbortSignal
  /** For tests: the delay before the QR view closes itself after success. */
  closeDelayMs?: number
}

export interface NewCredentials {
  appId: string
  appSecret: string
  brand: LarkBrand
  check: LarkAppCheck
}

const SCAN = "Scan a QR code to create it (recommended)"
const EXISTING = "Use an existing app (App ID + App Secret)"
const COLLECT_ALL = "Collect all group messages"
const MENTIONS_ONLY = "Only messages that @ the bot"

/** S3a: the QR view; resolves with the new app's credentials (already saved), or undefined. */
export function scanStep(
  c: SetupContext,
  lark: LarkSetupDeps,
  brand: LarkBrand,
  collect: boolean,
): Promise<NewCredentials | undefined> {
  return new Promise((resolve) => {
    let poll: AbortController | undefined
    let view: UiControl | undefined
    let result: NewCredentials | undefined
    let noticeTimer: ReturnType<typeof setTimeout> | undefined
    const data: QrViewData = {
      brand,
      phase: "requesting",
      dark: c.qr.dark,
      invert: c.qr.invert,
      linkOnly: c.qr.style === "link",
      ...(c.qr.style !== "auto" && c.qr.style !== "link" ? { prefer: c.qr.style } : {}),
      asciiOnly: c.qr.asciiOnly,
      renderQr: lark.renderQr,
    }
    const render = () => view?.requestRender()
    const notice = (text: string, tone: "success" | "warning" | "error" | "muted") => {
      data.notice = { text, tone }
      clearTimeout(noticeTimer)
      noticeTimer = setTimeout(() => {
        data.notice = undefined
        render()
      }, 3000)
      render()
    }
    const begin = async () => {
      poll?.abort()
      const controller = new AbortController()
      poll = controller
      const signal = controller.signal
      data.phase = "requesting"
      data.start = undefined
      data.message = undefined
      render()
      try {
        const start = await lark.beginRegistration({ brand, collectGroupMessages: collect, signal })
        if (signal.aborted) return
        data.start = start
        data.phase = "waiting"
        render()
        const r = await lark.waitForRegistration(start, { signal, onTick: render })
        if (signal.aborted) return
        if (r.state !== "done") {
          data.phase =
            r.state === "error" ? "error" : r.state === "denied" || r.state === "expired" ? r.state : "error"
          if (r.state === "error") data.message = r.message
          render()
          return
        }
        data.phase = "checking"
        render()
        // Save at once: cancelling a later step must not lose the app that was just created.
        await c.secure()
        writeLarkCredentials(c.home, { appId: r.appId, appSecret: r.appSecret, brand: r.brand })
        const check = await lark.checkLarkApp(
          { appId: r.appId, appSecret: r.appSecret, brand: r.brand },
          { signal },
        )
        result = { appId: r.appId, appSecret: r.appSecret, brand: r.brand, check }
        data.phase = "done"
        if (check.ok) data.botName = check.bot.name ?? check.bot.openId
        else data.notice = { text: describeCheck(check), tone: "warning" }
        render()
        setTimeout(() => view?.close(), c.closeDelayMs ?? (check.ok ? 800 : 4000))
      } catch (error) {
        if (signal.aborted) return
        data.phase = "error"
        data.message = errorMessage(error)
        render()
      }
    }
    data.controller = {
      opened(v) {
        view = v
        void begin()
      },
      key(key) {
        const url = data.start?.url
        if (key === "o" && url)
          void openUrl(c.run, url).then((ok) =>
            notice(
              ok ? "Opened in the browser" : "Could not open a browser; copy the link instead",
              ok ? "success" : "warning",
            ),
          )
        else if (key === "c" && url)
          void copyText(c.run, url).then((ok) =>
            notice(ok ? "Copied" : "Could not reach the clipboard", ok ? "success" : "warning"),
          )
        else if (key === "v") {
          data.invert = !data.invert
          render()
        } else if (key === "a") {
          data.linkOnly = !data.linkOnly
          render()
        } else if (key === "r" && data.phase !== "checking" && data.phase !== "done") void begin()
      },
      closed() {
        poll?.abort()
        clearTimeout(noticeTimer)
        view = undefined
        resolve(result)
      },
    }
    c.signal?.addEventListener("abort", () => view?.close(), { once: true })
    if (!c.openView({ kind: QR_VIEW, data, placement: "fullscreen" })) {
      c.print(
        "Cannot show the QR code right now (another screen is open). Run /connector setup again.",
        "warning",
      )
      resolve(undefined)
    }
  })
}

/** S3b: paste App ID + App Secret into a card form, with a Test connection action. */
export async function credentialsStep(
  c: SetupContext,
  lark: LarkSetupDeps,
  brand: LarkBrand,
): Promise<NewCredentials | undefined> {
  let tested: { key: string; check: LarkAppCheck } | undefined
  const keyOf = (v: Record<string, unknown>) => `${String(v.brand)}|${String(v.appId)}|${String(v.appSecret)}`
  const valid = (v: Record<string, unknown>) =>
    typeof v.appId === "string" &&
    /^cli_[0-9a-fA-F]{16}$/.test(v.appId.trim()) &&
    typeof v.appSecret === "string" &&
    v.appSecret.trim().length > 0
  const check = async (v: Record<string, unknown>, signal: AbortSignal) => {
    const result = await lark.checkLarkApp(
      {
        appId: String(v.appId).trim(),
        appSecret: String(v.appSecret).trim(),
        brand: v.brand === "lark" ? "lark" : "feishu",
      },
      { signal },
    )
    tested = { key: keyOf(v), check: result }
    return result
  }
  const spec: FormSpec = {
    title: `Connect a ${brandName(brand)} app`,
    layout: "card",
    description:
      "Paste the credentials from the developer console (Credentials & Basic Info). The secret is stored only on this machine.",
    submitLabel: "Continue",
    fields: [
      {
        id: "brand",
        type: "select",
        label: "Platform",
        default: brand,
        options: [
          { value: "feishu", label: "Feishu", description: "open.feishu.cn" },
          { value: "lark", label: "Lark", description: "open.larksuite.com" },
        ],
      },
      {
        id: "appId",
        type: "text",
        label: "App ID",
        placeholder: "cli_…",
        required: true,
        pattern: "cli_[0-9a-fA-F]{16}",
        patternMessage: "looks like cli_ followed by 16 hex digits",
      },
      { id: "appSecret", type: "secret", label: "App Secret", required: true },
      {
        id: "test",
        type: "action",
        label: "Test connection",
        buttonLabel: "Test connection",
        shortcut: "ctrl+t",
        recommended: true,
        auto: { watch: ["appId", "appSecret"], ready: valid },
        async run({ values, signal, progress }) {
          if (!valid(values)) return { message: "Enter the App ID and App Secret first", tone: "warning" }
          progress("Checking…")
          const result = await check(values, signal)
          return result.ok
            ? { message: `✓ ${describeCheck(result)}`, tone: "success" }
            : { message: describeCheck(result), tone: result.reason === "not_ready" ? "warning" : "error" }
        },
      },
    ],
    async beforeSubmit({ values, signal, progress }) {
      if (tested?.key !== keyOf(values)) {
        progress("Checking…")
        await check(values, signal)
      }
      const result = tested!.check
      if (!result.ok && result.reason !== "not_ready")
        return { message: describeCheck(result), tone: "error" }
      return undefined
    },
  }
  const values = await c.ui.form(spec, { signal: c.signal })
  if (!values) return undefined
  const creds = {
    appId: String(values.appId).trim(),
    appSecret: String(values.appSecret).trim(),
    brand: (values.brand === "lark" ? "lark" : "feishu") as LarkBrand,
  }
  await c.secure()
  writeLarkCredentials(c.home, creds)
  const result = tested && tested.key === keyOf(values) ? tested.check : await lark.checkLarkApp(creds)
  return { ...creds, check: result }
}

export interface FinishValues {
  cwd: string
  groupPolicy: PolicyPreset
  exposure: ConnectorConfig["defaults"]["exposure"]
  startNow: boolean
}

/** S4's form spec (exported for tests). */
export function finishForm(
  c: Pick<SetupContext, "cwd">,
  creds: NewCredentials,
  collect: boolean,
  current?: ConnectorConfig,
): FormSpec {
  const bot = creds.check.ok ? `Bot “${creds.check.bot.name ?? creds.check.bot.openId}”` : "Bot not ready yet"
  return {
    title: "Finish setting up",
    layout: "card",
    description: [
      `${bot} · ${brandName(creds.brand)} · ${collect ? "collects all group messages (requested)" : "sees only messages that @ it"}`,
      "Chat sessions use the same permission mode and rules as this terminal.",
    ].join("\n"),
    submitLabel: "Finish",
    fields: [
      {
        id: "cwd",
        type: "text",
        label: "Workspace",
        default: current?.defaults.cwd ?? c.cwd,
        required: true,
        help: "Chat sessions run here; a chat message can never choose another directory.",
        validate: (v) => (isDirectory(v.trim()) ? undefined : "must be an existing absolute directory"),
      },
      {
        id: "groupPolicy",
        type: "select",
        label: "Group access",
        help: "Who can start a session in a group chat",
        default: "allowlist-mention",
        options: GROUP_PRESETS.map((p) => ({
          value: p.preset,
          label: p.label,
          ...(p.preset === "allowlist-mention" ? { description: "recommended" } : {}),
        })),
      },
      {
        id: "exposure",
        type: "select",
        label: "Chat shows",
        default: current?.defaults.exposure ?? "summary",
        options: EXPOSURES.map((e) => ({ value: e.value, label: e.label })),
      },
      {
        id: "startNow",
        type: "checkbox",
        label: "Start now",
        help: "Start the chat hub in the background",
        default: true,
      },
    ],
    preview: (values) =>
      values.groupPolicy === "respond-all"
        ? ["⚠ Anyone in a group can start a session with every message. Not recommended."]
        : values.groupPolicy === "record-only"
          ? ["Groups are only recorded; DMs from allowlisted people still get answers."]
          : [],
  }
}

/** Writes config.json for the new app and the S4 choices (creating it when missing). */
export async function saveSetup(
  c: Pick<SetupContext, "home" | "control">,
  creds: NewCredentials,
  collect: boolean,
  values: FinishValues,
): Promise<ConnectorConfig> {
  const patch = {
    platforms: {
      lark: {
        enabled: true,
        appId: creds.appId,
        brand: creds.brand,
        collectGroupMessages: collect,
        ...(creds.check.ok
          ? {
              botOpenId: creds.check.bot.openId,
              ...(creds.check.bot.name ? { botName: creds.check.bot.name } : {}),
            }
          : {}),
      },
    },
    defaults: {
      cwd: values.cwd.trim(),
      exposure: values.exposure,
      group: { ...POLICY_PRESETS[values.groupPolicy] },
    },
  }
  const existing = readConfig(c.home)
  if (!existing) return writeConfig(c.home, mergePatch(freshConfig(values.cwd.trim()), patch))
  return c.control.updateConfig((draft) => Object.assign(draft, mergePatch(draft, patch)))
}

export async function runSetup(c: SetupContext): Promise<"done" | "cancelled"> {
  let brand = c.brand
  if (!brand) {
    const platform = await c.ui.choose("Connect a chat platform", ["Feishu", "Lark", "Slack"], {
      sections: [{ at: 0 }],
      descriptions: ["open.feishu.cn", "open.larksuite.com", "Coming later"],
      signal: c.signal,
    })
    if (!platform) return "cancelled"
    if (platform.option === "Slack") {
      c.print("Slack support is coming later; Feishu and Lark work today.")
      return "cancelled"
    }
    brand = platform.option === "Lark" ? "lark" : "feishu"
  }
  const method = await c.ui.choose("Create the bot app", [SCAN, EXISTING], {
    sections: [{ at: 0 }],
    descriptions: [
      `Creates a ${brandName(brand)} app with the bot, events and card callbacks preset`,
      "Paste credentials from the developer console",
    ],
    signal: c.signal,
  })
  if (!method) return "cancelled"
  const lark = await c.lark()
  let collect = true
  let creds: NewCredentials | undefined
  if (method.option === SCAN) {
    const choice = await c.ui.choose("Collect all group messages?", [COLLECT_ALL, MENTIONS_ONLY], {
      sections: [{ at: 0 }],
      descriptions: [
        "Adds the im:message.group_msg permission. It is sensitive; your admin may need to approve it",
        "The bot sees only messages that @ it",
      ],
      signal: c.signal,
    })
    if (!choice) return "cancelled"
    collect = choice.option === COLLECT_ALL
    creds = await scanStep(c, lark, brand, collect)
  } else {
    creds = await credentialsStep(c, lark, brand)
    collect = readConfig(c.home)?.platforms.lark?.collectGroupMessages ?? true
  }
  if (!creds) return "cancelled"
  const values = (await c.ui.form(finishForm(c, creds, collect, readConfig(c.home)), { signal: c.signal })) as
    | FinishValues
    | undefined
  if (!values) {
    c.print(`The ${brandName(creds.brand)} app is saved; run /connector to finish setting up.`, "warning")
    return "cancelled"
  }
  const config = await saveSetup(c, creds, collect, values)
  let banner: Banner | undefined
  if (values.startNow) {
    try {
      const snap = await c.control.snapshot()
      if (snap.running) await c.control.restart()
      else await c.control.start()
      if (!config.owner) {
        const claim = await c.control.createClaim()
        banner = { kind: "claim", code: claim.code, expiresAt: claim.expiresAt }
      }
    } catch (error) {
      c.print(`The hub did not start: ${errorMessage(error)}`, "error")
      banner = config.owner ? undefined : { kind: "start" }
    }
  } else if (!config.owner) banner = { kind: "start" }
  c.openManage(banner)
  return "done"
}
