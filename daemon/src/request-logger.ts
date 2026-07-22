/**
 * 请求日志 — v4 协议详细 in/out 日志
 *
 * - 大 body（>1KB）console 输出截断
 * - 4xx → WARN，5xx → ERROR，2xx → INFO
 */

const MAX_LOG_BODY_BYTES = 1024
const SENSITIVE_FIELD = /(?:api[_-]?key|auth[_-]?token|access[_-]?token|password|secret)/i

function truncate(s: string, max = MAX_LOG_BODY_BYTES): string {
  if (s.length <= max) return s
  return `${s.slice(0, max)}... (${s.length} bytes)`
}

function redactBody(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(redactBody)
  if (!body || typeof body !== 'object') return body

  return Object.fromEntries(
    Object.entries(body as Record<string, unknown>).map(([key, value]) => [
      key,
      SENSITIVE_FIELD.test(key) ? '[REDACTED]' : redactBody(value),
    ]),
  )
}

function safeBodyPreview(body: unknown): { bytes: number; preview: string } {
  if (body == null) return { bytes: 0, preview: '' }
  let str: string
  if (typeof body === 'string') str = body
  else {
    try {
      str = JSON.stringify(redactBody(body))
    } catch {
      str = String(body)
    }
  }
  return { bytes: Buffer.byteLength(str, 'utf8'), preview: truncate(str) }
}

export function logHttpIn(
  requestId: string,
  method: string,
  path: string,
  body: unknown,
  clientIp: string | undefined,
): void {
  const { bytes, preview } = safeBodyPreview(body)
  const ip = clientIp ?? '-'
  console.log(
    `[INFO] rid=${requestId} http=in method=${method} path=${path} bodyBytes=${bytes} client=${ip}${
      preview ? ` body=${preview}` : ''
    }`,
  )
}

export function logHttpOut(
  requestId: string,
  status: number,
  durationMs: number,
  body: unknown,
  err?: Error,
): void {
  const { bytes, preview } = safeBodyPreview(body)
  const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO'
  const stream: 'log' | 'warn' | 'error' =
    level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'log'

  const baseLine =
    `[${level}] rid=${requestId} http=out status=${status} durationMs=${durationMs} respBytes=${bytes}` +
    (preview ? ` body=${preview}` : '')

  console[stream](baseLine)
  if (status >= 500 && err?.stack) {
    console.error(err.stack)
  }
}
