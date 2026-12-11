import { describe, expect, test } from "bun:test"
import jsQR from "jsqr"
import { encodeQr } from "../../src/qr/encode.ts"
import { cliQrCaps, type QrCaps, type QrRender, renderQr, SGR_QR_ON, SGR_RESET } from "../../src/qr/render.ts"

// Typical device-flow links: plain (96), with the group_msg addon (192), and a long one (364).
function link(len: number): string {
  const base =
    "https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk&source=node-sdk/amira&x="
  return (base + "q".repeat(Math.max(0, len - base.length))).slice(0, len)
}

const BIG: Omit<QrCaps, "darkBackground" | "ansi"> = { width: 300, height: 300, asciiOnly: false }

/**
 * Turn rendered text back into what a camera sees on screen: glyph cells in the foreground colour,
 * the rest in the background colour. 4 px per module.
 */
function screenshot(
  r: QrRender,
  screen: { fg: number; bg: number },
): { data: Uint8ClampedArray; w: number; h: number } {
  const SCALE = 4
  const lines = r.lines.map((l) => l.replaceAll(SGR_QR_ON, "").replaceAll(SGR_RESET, ""))
  const grid: boolean[][] = [] // true = ink (foreground)
  for (const line of lines) {
    const chars = [...line]
    if (r.style === "halfblock") {
      grid.push(chars.map((c) => c === "█" || c === "▀"))
      grid.push(chars.map((c) => c === "█" || c === "▄"))
    } else {
      const row: boolean[] = []
      for (let i = 0; i < chars.length; i += 2) row.push(chars[i] === "#")
      grid.push(row)
    }
  }
  // A light margin around the whole thing, as the terminal around the code would be.
  const pad = 4
  const mw = grid[0]!.length + pad * 2
  const mh = grid.length + pad * 2
  const w = mw * SCALE
  const h = mh * SCALE
  const data = new Uint8ClampedArray(w * h * 4)
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const gy = Math.floor(py / SCALE) - pad
      const gx = Math.floor(px / SCALE) - pad
      const ink = grid[gy]?.[gx] ?? false
      const v = ink ? screen.fg : screen.bg
      const i = (py * w + px) * 4
      data[i] = data[i + 1] = data[i + 2] = v
      data[i + 3] = 255
    }
  }
  return { data, w, h }
}

function decode(
  r: QrRender,
  screen: { fg: number; bg: number },
  inversion: "dontInvert" | "attemptBoth" = "dontInvert",
) {
  const s = screenshot(r, screen)
  return jsQR(s.data, s.w, s.h, { inversionAttempts: inversion })?.data
}

const DARK_SCREEN = { fg: 230, bg: 20 } // light text on a dark theme
const LIGHT_SCREEN = { fg: 20, bg: 240 } // dark text on a light theme
const ANSI_SCREEN = { fg: 0, bg: 255 } // SGR 30;107 on any theme

describe("encodeQr", () => {
  test("ECC L sizes match the spike (96 chars v5, 192 chars v8)", () => {
    expect(encodeQr(link(96)).version).toBe(5)
    expect(encodeQr(link(96)).size).toBe(37)
    expect(encodeQr(link(192)).version).toBe(8)
    expect(encodeQr(link(192)).size).toBe(49)
  })
})

describe("renderQr round trip through jsQR", () => {
  for (const len of [96, 192, 364]) {
    const text = link(len)
    test(`halfblock, dark background, ${len} chars`, () => {
      const r = renderQr(text, { ...BIG, darkBackground: true, ansi: false })
      expect(r.style).toBe("halfblock")
      expect(decode(r, DARK_SCREEN)).toBe(text)
    })
    test(`halfblock, light background, ${len} chars`, () => {
      const r = renderQr(text, { ...BIG, darkBackground: false, ansi: false })
      expect(decode(r, LIGHT_SCREEN)).toBe(text)
    })
    test(`halfblock, ansi, ${len} chars`, () => {
      const r = renderQr(text, { ...BIG, darkBackground: true, ansi: true })
      expect(r.lines.every((l) => l.startsWith(SGR_QR_ON) && l.endsWith(SGR_RESET))).toBe(true)
      // Same picture on either theme: SGR fixes the colours.
      expect(decode(r, ANSI_SCREEN)).toBe(text)
    })
    test(`ascii, ${len} chars`, () => {
      const r = renderQr(text, { ...BIG, darkBackground: true, ansi: false }, "ascii")
      expect(r.style).toBe("ascii")
      expect(r.lines.every((l) => /^[# ]+$/.test(l))).toBe(true)
      expect(decode(r, DARK_SCREEN)).toBe(text)
    })
  }

  test("invert flips the ink: wrong-theme guess decodes only as an inverted code", () => {
    const text = link(96)
    const normal = renderQr(text, { ...BIG, darkBackground: true, ansi: false })
    const inverted = renderQr(text, { ...BIG, darkBackground: true, ansi: false, invert: true })
    expect(inverted.lines).not.toEqual(normal.lines)
    // Inverted for a dark screen = correct for a light screen.
    expect(decode(inverted, LIGHT_SCREEN)).toBe(text)
    expect(decode(inverted, DARK_SCREEN)).toBeUndefined()
    expect(decode(inverted, DARK_SCREEN, "attemptBoth")).toBe(text)
  })

  test("quiet zone defaults to 2 modules and is configurable", () => {
    const qr = encodeQr(link(96))
    const r = renderQr(link(96), { ...BIG, darkBackground: false, ansi: false })
    expect(r.cols).toBe(qr.size + 4)
    // light background: ink = dark modules, so the quiet-zone rows are blank
    expect(r.lines[0]!.trim()).toBe("")
    const r4 = renderQr(link(96), { ...BIG, darkBackground: false, ansi: false, quietZone: 4 })
    expect(r4.cols).toBe(qr.size + 8)
    expect(decode(r4, LIGHT_SCREEN)).toBe(link(96))
  })

  test("dark background paints the quiet zone as solid light blocks", () => {
    const r = renderQr(link(96), { ...BIG, darkBackground: true, ansi: false })
    expect(r.lines[0]).toBe("█".repeat(r.cols))
  })
})

describe("renderQr size selection and fallback", () => {
  const text = link(96) // 37 modules + 2×2 quiet = 41 cols, 21 rows
  test("halfblock needs width >= cols and height >= rows + 8", () => {
    const fit = renderQr(text, { width: 41, height: 29, darkBackground: true, ansi: false, asciiOnly: false })
    expect(fit.style).toBe("halfblock")
    expect(fit.cols).toBe(41)
    expect(fit.rows).toBe(21)
    expect(fit.lines.length).toBe(21)
    expect(fit.need).toEqual({ width: 41, height: 29 })
    expect(
      renderQr(text, { width: 40, height: 29, darkBackground: true, ansi: false, asciiOnly: false }).style,
    ).toBe("link")
    expect(
      renderQr(text, { width: 41, height: 28, darkBackground: true, ansi: false, asciiOnly: false }).style,
    ).toBe("link")
  })
  test("ascii is used when halfblock does not fit only if twice the width fits (rarely)", () => {
    // halfblock never fits in less room than ascii, so the chain halfblock → ascii → link ends in link
    const r = renderQr(text, { width: 60, height: 20, darkBackground: true, ansi: false, asciiOnly: false })
    expect(r.style).toBe("link")
    expect(r.lines).toEqual([])
    expect(r.need).toEqual({ width: 41, height: 29 })
  })
  test("asciiOnly skips half blocks", () => {
    expect(
      renderQr(text, { width: 200, height: 100, darkBackground: true, ansi: false, asciiOnly: true }).style,
    ).toBe("ascii")
    expect(
      renderQr(text, { width: 81, height: 100, darkBackground: true, ansi: false, asciiOnly: true }).style,
    ).toBe("link")
    expect(
      renderQr(text, { width: 82, height: 49, darkBackground: true, ansi: false, asciiOnly: true }).style,
    ).toBe("ascii")
  })
  test("prefer link always gives link; prefer ascii never upgrades to halfblock", () => {
    expect(renderQr(text, { ...BIG, darkBackground: true, ansi: false }, "link").style).toBe("link")
    expect(
      renderQr(text, { width: 60, height: 100, darkBackground: true, ansi: false, asciiOnly: false }, "ascii")
        .style,
    ).toBe("link")
  })
  test("group_msg link (192 chars, v8) needs 53×27 for the code", () => {
    const r = renderQr(link(192), { ...BIG, darkBackground: true, ansi: false })
    expect(r.version).toBe(8)
    expect(r.cols).toBe(53)
    expect(r.rows).toBe(27)
  })
})

describe("cliQrCaps", () => {
  test("TTY gets ansi; NO_COLOR, pipes and TERM=dumb do not", () => {
    expect(cliQrCaps({ isTTY: true, columns: 100 }, {}).ansi).toBe(true)
    expect(cliQrCaps({ isTTY: true, columns: 100 }, { NO_COLOR: "1" }).ansi).toBe(false)
    expect(cliQrCaps({ isTTY: false, columns: 100 }, {}).ansi).toBe(false)
    const dumb = cliQrCaps({ isTTY: true, columns: 100 }, { TERM: "dumb" })
    expect(dumb.ansi).toBe(false)
    expect(dumb.asciiOnly).toBe(true)
    expect(cliQrCaps({ isTTY: true }, {}).width).toBe(80)
  })
})
