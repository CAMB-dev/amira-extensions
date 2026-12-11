/**
 * Light or dark background, for the QR code's ink (spec §13.3). The view API strips colours, so
 * the code is drawn with glyphs in the foreground colour: on a dark background the glyphs are the
 * light modules. `themeVariant`/`theme` saying light means light; anything else (auto, unknown)
 * means dark, Amira's default. U1 (ViewRenderOptions.theme.dark) will replace the guess.
 */
export interface ThemeSettings {
  readonly theme?: string
  readonly themeVariant?: "auto" | "dark" | "light"
}

export function isDarkTheme(settings: ThemeSettings | undefined, renderTheme?: { dark?: boolean }): boolean {
  if (typeof renderTheme?.dark === "boolean") return renderTheme.dark
  if (settings?.themeVariant === "light") return false
  if (settings?.themeVariant === "dark") return true
  const name = settings?.theme?.toLowerCase() ?? ""
  if (name === "light" || name.endsWith("-light") || name.startsWith("light-")) return false
  return true
}
