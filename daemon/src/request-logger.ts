const MAX_ERROR_PREVIEW_BYTES = 1024

function truncateUtf8(text: string): { preview: string; truncated: boolean } {
  const encoded = Buffer.from(text, 'utf8')
  if (encoded.byteLength <= MAX_ERROR_PREVIEW_BYTES) return { preview: text, truncated: false }

  const suffix = `... (${encoded.byteLength} bytes, truncated)`
  let end = MAX_ERROR_PREVIEW_BYTES - Buffer.byteLength(suffix, 'utf8')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  while (end > 0) {
    try {
      return { preview: `${decoder.decode(encoded.subarray(0, end))}${suffix}`, truncated: true }
    } catch {
      end -= 1
    }
  }
  return { preview: suffix, truncated: true }
}

export function logHttpIn(
  requestId: string,
  method: string,
  path: string,
  reqBytes: number,
  clientIp: string | undefined,
): void {
  console.log(
    `[INFO] rid=${requestId} http=in method=${method} path=${path} reqBytes=${reqBytes} client=${clientIp ?? '-'}`,
  )
}

export function logHttpOut(
  requestId: string,
  method: string,
  path: string,
  status: number,
  durationMs: number,
  respBytes: number,
  errorBody?: string,
  err?: Error,
): void {
  const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO'
  const stream: 'log' | 'warn' | 'error' =
    level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'log'
  const preview = status >= 400 && errorBody ? truncateUtf8(errorBody) : undefined
  const line =
    `[${level}] rid=${requestId} http=out method=${method} path=${path} status=${status}` +
    ` durationMs=${durationMs} respBytes=${respBytes}` +
    (preview ? ` body=${preview.preview} bodyTruncated=${preview.truncated}` : '')

  console[stream](line)
  if (status >= 500 && err?.stack) console.error(err.stack)
}

export function logHttpStreamOut(
  requestId: string,
  method: string,
  path: string,
  status: number,
  durationMs: number,
  sentBytes: number,
  termination: 'completed' | 'cancelled' | 'failed',
): void {
  if (termination === 'completed') {
    logHttpOut(requestId, method, path, status, durationMs, sentBytes)
    return
  }
  const level = termination === 'failed' ? 'ERROR' : 'WARN'
  const stream: 'warn' | 'error' = termination === 'failed' ? 'error' : 'warn'
  console[stream](
    `[${level}] rid=${requestId} http=out method=${method} path=${path} status=${status}` +
      ` durationMs=${durationMs} sentBytes=${sentBytes} termination=${termination}`,
  )
}
