import type { PanelLine, ToolLine } from "@amira/api"

/** The project panel draws plain text lines; API 0.1.72 widened PanelLine with segment lines. */
export function panelLineText(line: PanelLine): string {
  if (line.kind === "segments") throw new Error("Expected a plain text panel line")
  return line.text
}

export function textLines(lines: readonly PanelLine[]): ToolLine[] {
  for (const line of lines) panelLineText(line)
  return lines as ToolLine[]
}
