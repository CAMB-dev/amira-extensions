/**
 * Terminal QR rendering (spec §13).
 *
 * halfblock: one character per column and two module rows per line, drawn with █ ▀ ▄ and space.
 * ascii:     "##" / "  " per module, one module row per line (twice as wide; for terminals without
 *            block glyphs).
 * link:      no code; the caller shows the link (it should always show the link anyway).
 *
 * Which modules a glyph paints ("ink"):
 * - ansi (CLI on a colour TTY): SGR 30;107 (black on bright white), the glyph paints dark modules,
 *   so it scans on dark and light themes alike.
 * - no colour (TUI views strip ANSI; NO_COLOR; pipes): the glyph is drawn in the terminal's
 *   foreground colour. On a dark background it paints the light modules (and the quiet zone), on a
 *   light background the dark ones.
 * - invert flips the ink, for terminals where the guess is wrong.
 */
import { encodeQr } from "./encode.ts"

export type QrStyle = "halfblock" | "ascii" | "link"

export interface QrCaps {
  width: number
  height: number
  /** 视图里画“亮”模块还是“暗”模块：dark 主题画亮模块。 */
  darkBackground: boolean
  /** CLI 才有：可以用 ANSI 背景色强制黑白。 */
  ansi: boolean
  asciiOnly: boolean
  invert?: boolean
  /** Default 2 (the standard asks for 4; phone scanners cope with 2). */
  quietZone?: number
}

export interface QrRender {
  style: QrStyle
  /** style === "link" 时为空。With ansi, lines carry SGR codes; `cols` is the visible width. */
  lines: string[]
  cols: number
  rows: number
  version: number
  /**
   * Smallest area (columns × lines, including the 8 spare lines for text around the code) in which
   * the half-block code fits. Lets the UI say "enlarge the terminal to W×H".
   */
  need: { width: number; height: number }
}

/** Lines left free around the code for the title, link, code and status. */
export const QR_TEXT_LINES = 8
export const SGR_QR_ON = "\x1b[30;107m"
export const SGR_RESET = "\x1b[0m"

/** Add a light quiet zone around the matrix. */
function withQuietZone(modules: boolean[][], quiet: number): boolean[][] {
  const n = modules.length + quiet * 2
  const out: boolean[][] = []
  for (let y = 0; y < n; y++) {
    const row: boolean[] = new Array(n).fill(false)
    const src = modules[y - quiet]
    if (src) for (let x = 0; x < src.length; x++) row[x + quiet] = src[x]!
    out.push(row)
  }
  return out
}

export function renderHalfBlock(matrix: boolean[][], inkIsDark: boolean): string[] {
  const out: string[] = []
  const n = matrix.length
  for (let y = 0; y < n; y += 2) {
    let line = ""
    const top = matrix[y]!
    const bottom = matrix[y + 1]
    for (let x = 0; x < top.length; x++) {
      const t = top[x] === inkIsDark
      // An odd last row: the missing half is light (part of the quiet zone).
      const b = (bottom ? bottom[x]! : false) === inkIsDark
      line += t && b ? "█" : t ? "▀" : b ? "▄" : " "
    }
    out.push(line)
  }
  return out
}

export function renderAscii(matrix: boolean[][], inkIsDark: boolean): string[] {
  return matrix.map((row) => row.map((d) => (d === inkIsDark ? "##" : "  ")).join(""))
}

function order(prefer: QrStyle | undefined, asciiOnly: boolean): QrStyle[] {
  if (prefer === "link") return ["link"]
  if (prefer === "ascii" || asciiOnly) return ["ascii", "link"]
  return ["halfblock", "ascii", "link"]
}

export function renderQr(text: string, caps: QrCaps, prefer?: QrStyle): QrRender {
  const qr = encodeQr(text)
  const quiet = Math.max(0, caps.quietZone ?? 2)
  const n = qr.size + quiet * 2
  const half = { cols: n, rows: Math.ceil(n / 2) }
  const need = { width: half.cols, height: half.rows + QR_TEXT_LINES }
  // ansi: fixed black-on-white, glyph = dark. Otherwise glyph = light on dark backgrounds.
  const inkIsDark = (caps.ansi ? true : !caps.darkBackground) !== Boolean(caps.invert)
  const fits = (cols: number, rows: number) => caps.width >= cols && caps.height >= rows + QR_TEXT_LINES
  for (const style of order(prefer, caps.asciiOnly)) {
    if (style === "halfblock" && fits(half.cols, half.rows)) {
      const lines = renderHalfBlock(withQuietZone(qr.modules, quiet), inkIsDark)
      return { style, lines: caps.ansi ? lines.map(paint) : lines, ...half, version: qr.version, need }
    }
    if (style === "ascii" && fits(n * 2, n)) {
      const lines = renderAscii(withQuietZone(qr.modules, quiet), inkIsDark)
      return {
        style,
        lines: caps.ansi ? lines.map(paint) : lines,
        cols: n * 2,
        rows: n,
        version: qr.version,
        need,
      }
    }
  }
  return { style: "link", lines: [], cols: 0, rows: 0, version: qr.version, need }
}

function paint(line: string): string {
  return SGR_QR_ON + line + SGR_RESET
}

/**
 * Caps for printing to a terminal stream from the CLI (`amira connector setup`). ANSI colours on a
 * TTY unless NO_COLOR or TERM=dumb; ASCII only for TERM=dumb. Without colour, assume a dark
 * background (the common default) unless told otherwise.
 */
export function cliQrCaps(
  stream: { isTTY?: boolean; columns?: number; rows?: number },
  env: Record<string, string | undefined> = process.env,
  opts: { darkBackground?: boolean; invert?: boolean } = {},
): QrCaps {
  const dumb = env.TERM === "dumb"
  return {
    width: stream.columns ?? 80,
    // A CLI scrolls; the height only matters for the spare-lines rule, so allow plenty.
    height: stream.rows && stream.rows > 0 ? Math.max(stream.rows, 200) : 200,
    darkBackground: opts.darkBackground ?? true,
    ansi: Boolean(stream.isTTY) && !env.NO_COLOR && !dumb,
    asciiOnly: dumb,
    invert: opts.invert,
  }
}
