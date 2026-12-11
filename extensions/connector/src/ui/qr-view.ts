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

/** Narrowest text column beside the code. */
const SIDE_MIN = 30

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
  const url = data.start?.url
  const base: ViewLine[] = []
  if (url) {
    base.push({ kind: "muted", text: "Or open this link:" })
    base.push({ kind: "accent", text: url, wrap: true })
    if (data.start?.userCode) base.push({ kind: "muted", text: `Code: ${data.start.userCode}` })
  }
  base.push(statusLine(data, ctx.now))
  if (data.notice)
    base.push({ kind: data.notice.tone === "muted" ? "muted" : data.notice.tone, text: data.notice.text })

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
  const buttonRows = buttons.length && innerWidth >= 40 ? 2 : 0

  // Info lines are indented two cells and may wrap; count wrapped rows to size the layout.
  const rowsAt = (lines: ViewLine[], width: number) =>
    lines.reduce(
      (n, l) =>
        n + ("wrap" in l && l.wrap && "text" in l ? Math.max(1, Math.ceil(l.text.length / width)) : 1),
      0,
    )
  // The code goes above the text when that fits, else beside it (a wide but short terminal: the
  // group-message addon makes the code 27 lines tall), else only the link is shown.
  let qr: { lines: string[]; cols: number; rows: number } | undefined
  let side = false
  let sideWidth = 0
  const info: ViewLine[] = []
  if (url && (data.phase === "waiting" || data.phase === "checking")) {
    if (data.linkOnly) info.push({ kind: "muted", text: "QR code hidden (a shows it again).", wrap: true })
    else {
      const render = data.renderQr(
        url,
        {
          width: innerWidth,
          // Height is decided below from the real layout, not the renderer's fixed allowance.
          height: Number.MAX_SAFE_INTEGER,
          darkBackground: data.dark,
          ansi: false,
          // ASCII glyph themes cannot draw half blocks either.
          asciiOnly: data.asciiOnly || (ctx.glyphs?.rule !== undefined && ctx.glyphs.rule !== "─"),
          invert: data.invert,
        },
        data.prefer,
      )
      const cols = render.style === "link" ? (render.need?.width ?? render.cols) : render.cols
      const rows = render.style === "link" ? Math.ceil((render.need?.width ?? render.cols) / 2) : render.rows
      const stackedNeed = rows + 1 + rowsAt(base, innerWidth - 3) + buttonRows
      sideWidth = innerWidth - cols - 6
      const sideNeed = Math.max(rows, rowsAt(base, Math.max(10, sideWidth))) + buttonRows
      if (render.style !== "link" && stackedNeed <= innerHeight) qr = render
      else if (render.style !== "link" && sideWidth >= SIDE_MIN && sideNeed <= innerHeight) {
        qr = render
        side = true
      } else {
        // What the terminal needs, counting what sits around the view (input box, key hints).
        const extraCols = Math.max(4, (process.stdout?.columns ?? 0) - innerWidth)
        const extraRows = Math.max(6, (process.stdout?.rows ?? 0) - innerHeight)
        const sideAt = Math.max(rows, rowsAt(base, SIDE_MIN)) + buttonRows
        const need =
          sideAt < stackedNeed
            ? { width: cols + 6 + SIDE_MIN + extraCols, height: sideAt + extraRows }
            : { width: Math.max(cols, 40) + extraCols, height: stackedNeed + extraRows }
        info.push({
          kind: "warning",
          text: `Enlarge the terminal to ${need.width}×${need.height} for the QR code, or press o to open the link.`,
          wrap: true,
        })
      }
    }
  }
  info.push(...base)

  const children: { node: UiNode; size?: number }[] = []
  const infoNode = (rows: number): { node: UiNode; size?: number } => ({
    node: {
      type: "row",
      children: [
        { node: { type: "spacer" }, size: 2 },
        { node: { type: "text", lines: info } },
        { node: { type: "spacer" }, size: 1 },
      ],
    },
    ...(buttons.length ? { size: rows } : {}),
  })
  // No id on the QR text: an id would add a focus marker column and break the code.
  const qrNode = (pad: string): UiNode => ({
    type: "text",
    lines: qr!.lines.map((l) => ({
      kind: "segments",
      parts: [{ kind: "text", text: pad + l } satisfies ViewSegment],
    })),
  })
  if (qr && side) {
    const infoRows = rowsAt(info, Math.max(10, sideWidth))
    const height = Math.max(qr.rows, infoRows)
    const top = Math.max(0, Math.floor((innerHeight - height - buttonRows) / 2))
    if (top) children.push({ node: { type: "spacer" }, size: top })
    const infoTop = Math.max(0, Math.floor((qr.rows - infoRows) / 2))
    children.push({
      node: {
        type: "row",
        children: [
          { node: { type: "spacer" }, size: 2 },
          { node: qrNode(""), size: qr.cols },
          { node: { type: "spacer" }, size: 3 },
          {
            node: {
              type: "column",
              children: [
                ...(infoTop ? [{ node: { type: "spacer" } as UiNode, size: infoTop }] : []),
                { node: { type: "text", lines: info } as UiNode, size: infoRows },
              ],
            },
          },
          { node: { type: "spacer" }, size: 1 },
        ],
      },
      size: height,
    })
  } else {
    const infoRows = rowsAt(info, Math.max(10, innerWidth - 3))
    const block = (qr ? qr.rows + 1 : 0) + infoRows + buttonRows
    const top = Math.max(0, Math.floor((innerHeight - block) / 2))
    if (top) children.push({ node: { type: "spacer" }, size: top })
    if (qr) {
      children.push({
        node: qrNode(" ".repeat(Math.max(0, Math.floor((innerWidth - qr.cols) / 2)))),
        size: qr.rows,
      })
      if (innerHeight - qr.rows - infoRows >= 1) children.push({ node: { type: "spacer" }, size: 1 })
    }
    children.push(infoNode(infoRows))
  }
  const row: { node: UiNode; size?: number }[] = [{ node: { type: "spacer" }, size: 2 }]
  for (const b of buttons) {
    row.push({
      node: { type: "button", id: `qr-${b.id}`, key: b.id, label: b.label },
      size: b.label.length + 4, // "› " focus marker + [label]
    })
    row.push({ node: { type: "spacer" }, size: 1 })
  }
  if (buttonRows) {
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
