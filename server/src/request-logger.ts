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

export function logHttpIn(requestId: string, method: string, path: string, reqBytes: number): void {
  console.log(JSON.stringify({ level: 'info', requestId, http: 'in', method, path, reqBytes }))
}

export function logHttpOut(
  requestId: string,
  method: string,
  path: string,
  status: number,
  durationMs: number,
  respBytes: number,
  errorBody?: string,
): void {
  const preview = status >= 400 && errorBody ? truncateUtf8(errorBody) : undefined
  console.log(
    JSON.stringify({
      level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
      requestId,
      http: 'out',
      method,
      path,
      status,
      durationMs,
      respBytes,
      ...(preview ? { body: preview.preview, bodyTruncated: preview.truncated } : {}),
    }),
  )
}
