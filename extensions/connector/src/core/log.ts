/** Structured log sink; the hub writes these to hub.log after redaction. */
export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string, fields?: Record<string, unknown>): void
}

export const nullLogger: Logger = { info() {}, warn() {}, error() {} }

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
