/**
 * `connector.qr` (spec §14.4 S3a): a full-screen view with the scan-to-create QR code, the link
 * (always shown), the user code and a live countdown. The view only draws; the setup flow owns
 * polling and answers the keys through `data.controller`.
 */
import type { UiContext, UiControl, UiEvent, UiNode, ViewDefinition, ViewLine, ViewSegment } from "@amira/api"
import type { LarkBrand, LarkSetupDeps, QrStyle, RegistrationStart } from "./lark-deps.ts"

export const QR_VIEW = "connector.qr"

export type QrPhase = "requesting" | "waiting" | "checking" | "done" | "denied" | "expired" | "error"

export interface QrController {
  opened(view: UiControl): void
  key(key: string, view: UiControl): void
  closed(): void
}

export interface QrViewData {
  brand: LarkBrand
  phase: QrPhase
  start?: RegistrationStart
  message?: string
  botName?: string
  /** Dark background: draw the light modules as glyphs. */
  dark: boolean
  invert: boolean
  linkOnly: boolean
  /** From the qrStyle setting; undefined = auto. */
  prefer?: QrStyle
  asciiOnly: boolean
  notice?: { text: string; tone: "success" | "warning" | "error" | "muted" }
  renderQr: LarkSetupDeps["renderQr"]
  controller?: QrController
}

export const brandName = (brand: LarkBrand) => (brand === "lark" ? "Lark" : "Feishu")

function countdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}

function statusLine(data: QrViewData, now: number): ViewLine {
  switch (data.phase) {
    case "requesting":
      return {
        kind: "segments",
        parts: [{ kind: "spinner" }, { kind: "muted", text: " Requesting a code…" }],
      }
    case "waiting": {
      const left = data.start ? ` · expires in ${countdown(data.start.expiresAt - now)}` : ""
      return {
        kind: "segments",
        parts: [
          { kind: "spinner" },
          { kind: "text", text: " Waiting for the scan" },
          { kind: "muted", text: left },
        ],
      }
    }
    case "checking":
      return {
        kind: "segments",
        parts: [{ kind: "spinner" }, { kind: "text", text: " Authorised — checking the bot…" }],
      }
    case "done":
      return { kind: "success", text: `✓ App created${data.botName ? `: ${data.botName}` : ""}` }
    case "denied":
      return { kind: "error", text: "The request was declined in the app. Press r for a new code." }
    case "expired":
      return { kind: "error", text: "The code expired. Press r for a new code." }
    case "error":
      return {
        kind: "error",
        text: `${data.message ?? "Something went wrong"}. Press r to try again.`,
        wrap: true,
      }
  }
}

/** The view body for a given size; pure, so tests can check every width and height. */
export function qrViewUi(
  data: QrViewData,
  ctx: Pick<UiContext, "width" | "height" | "now" | "requestRefresh" | "glyphs">,
): UiNode {
  const title = `Scan with ${brandName(data.brand)} to create the Amira bot`
  // The box border takes one cell on each side.
  const innerWidth = Math.max(10, ctx.width - 2)
  const innerHeight = Math.max(4, ctx.height - 2)
  if (data.phase === "waiting" || data.phase === "requesting" || data.phase === "checking")
    ctx.requestRefresh?.(1000)
  const info: ViewLine[] = []
  let qr: { lines: string[]; cols: number; rows: number } | undefined
  const url = data.start?.url
  if (url && (data.phase === "waiting" || data.phase === "checking")) {
    const render = data.renderQr(
      url,
      {
        width: innerWidth,
        height: innerHeight,
        darkBackground: data.dark,
        ansi: false,
        // ASCII glyph themes cannot draw half blocks either.
        asciiOnly: data.asciiOnly || (ctx.glyphs?.rule !== undefined && ctx.glyphs.rule !== "─"),
        invert: data.invert,
      },
      data.linkOnly ? "link" : data.prefer,
    )
    if (render.style !== "link") qr = render
    else if (!data.linkOnly) {
      const need = render.need ?? { width: render.cols, height: render.rows + 8 }
      info.push({
        kind: "warning",
        text: `Enlarge the terminal to ${need.width + 4}×${need.height + 2} for the QR code, or press o to open the link.`,
        wrap: true,
      })
    } else info.push({ kind: "muted", text: "QR code hidden (a shows it again).", wrap: true })
  }
  if (url) {
    info.push({ kind: "muted", text: "Or open this link:" })
    info.push({ kind: "accent", text: url, wrap: true })
    if (data.start?.userCode) info.push({ kind: "muted", text: `Code: ${data.start.userCode}` })
  }
  info.push(statusLine(data, ctx.now))
  if (data.notice)
    info.push({ kind: data.notice.tone === "muted" ? "muted" : data.notice.tone, text: data.notice.text })

  const children: { node: UiNode; size?: number }[] = []
  // Info lines are indented two cells and may wrap; count wrapped rows to centre the block.
  const infoWidth = Math.max(10, innerWidth - 3)
  const infoRows = info.reduce(
    (n, l) =>
      n + ("wrap" in l && l.wrap && "text" in l ? Math.max(1, Math.ceil(l.text.length / infoWidth)) : 1),
    0,
  )
  const block = (qr ? qr.rows + 1 : 0) + infoRows + 2
  const top = Math.max(0, Math.floor((innerHeight - block) / 2))
  if (top) children.push({ node: { type: "spacer" }, size: top })
  if (qr) {
    const pad = " ".repeat(Math.max(0, Math.floor((innerWidth - qr.cols) / 2)))
    const lines: ViewLine[] = qr.lines.map((l) => ({
      kind: "segments",
      parts: [{ kind: "text", text: pad + l } satisfies ViewSegment],
    }))
    // No id on the QR text: an id would add a focus marker column and break the code.
    children.push({ node: { type: "text", lines }, size: qr.rows })
    if (innerHeight - qr.rows - infoRows >= 1) children.push({ node: { type: "spacer" }, size: 1 })
  }
  // Buttons make the view selectable, so it takes keyboard focus from the input (and mouse clicks).
  const buttons: { id: string; label: string }[] = data.start
    ? [
        { id: "o", label: "Open in browser" },
        { id: "c", label: "Copy link" },
        ...(data.phase === "waiting"
          ? [
              { id: "v", label: "Invert" },
              { id: "a", label: data.linkOnly ? "Show QR" : "Link only" },
            ]
          : []),
        ...(data.phase === "waiting" ||
        data.phase === "expired" ||
        data.phase === "denied" ||
        data.phase === "error"
          ? [{ id: "r", label: "New code" }]
          : []),
      ]
    : []
  const row: { node: UiNode; size?: number }[] = [{ node: { type: "spacer" }, size: 2 }]
  for (const b of buttons) {
    row.push({
      node: { type: "button", id: `qr-${b.id}`, key: b.id, label: b.label },
      size: b.label.length + 4, // "› " focus marker + [label]
    })
    row.push({ node: { type: "spacer" }, size: 1 })
  }
  children.push({
    node: {
      type: "row",
      children: [
        { node: { type: "spacer" }, size: 2 },
        { node: { type: "text", lines: info } },
        { node: { type: "spacer" }, size: 1 },
      ],
    },
    ...(buttons.length ? { size: infoRows } : {}),
  })
  if (buttons.length && innerWidth >= 40) {
    children.push({ node: { type: "spacer" }, size: 1 })
    children.push({ node: { type: "row", children: row }, size: 1 })
  }
  return { type: "box", title, border: "round", child: { type: "column", children } }
}

export function createQrView(): ViewDefinition<QrViewData> {
  return {
    kind: QR_VIEW,
    title: (data) => `Connect ${brandName(data.brand)}`,
    hostKeys: "full",
    // Tab moves between the buttons; F6 reaches the input.
    needsTab: true,
    follow: false,
    keys: [
      { key: "o", label: "open in browser" },
      { key: "c", label: "copy link" },
      { key: "v", label: "invert" },
      { key: "a", label: "link only" },
      { key: "r", label: "new code" },
    ],
    onOpen: (data, view) => data.controller?.opened(view),
    onClose: (data) => data.controller?.closed(),
    ui: (data, ctx) => qrViewUi(data, ctx),
    onEvent(event: UiEvent, data, view) {
      if (event.type === "key") data.controller?.key(String(event.key), view)
      else if (event.type === "activate" && event.id.startsWith("qr-")) data.controller?.key(event.key, view)
    },
  }
}
