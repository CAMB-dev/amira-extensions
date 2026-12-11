import { encode } from "uqr"

export interface QrMatrix {
  /** Modules per side, without a quiet zone. */
  size: number
  /** modules[y][x], true = dark module. */
  modules: boolean[][]
  version: number
}

/**
 * Encode text as a QR matrix at error correction level L (the smallest symbol; a link of ~100
 * characters fits version 5). uqr may raise the level when the chosen version has room for it,
 * which never makes the symbol bigger.
 */
export function encodeQr(text: string): QrMatrix {
  const r = encode(text, { ecc: "L", boostEcc: true, border: 0 })
  return { size: r.size, modules: r.data, version: r.version }
}
