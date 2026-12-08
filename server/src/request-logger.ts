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

/**
 * 5xx 里的「电脑离线」是预期业务态：对离线电脑的任何 daemon 调用都会得到 ComputerOffline，
 * 不是服务端故障。记 warn，避免它把 error 日志淹掉（其余 5xx 仍是 error）。
 */
function isExpectedOffline(errorBody: string | undefined): boolean {
  if (errorBody === undefined) return false
  try {
    const body: unknown = JSON.parse(errorBody)
    return (
      typeof body === 'object' &&
      body !== null &&
      (body as { code?: unknown }).code === 'ComputerOffline'
    )
  } catch {
    // 非 JSON 响应体按状态判级
    return false
  }
}

function httpLogLevel(status: number, errorBody: string | undefined): 'info' | 'warn' | 'error' {
  if (status < 400) return 'info'
  if (status < 500) return 'warn'
  if (isExpectedOffline(errorBody)) return 'warn'
  return 'error'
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
      level: httpLogLevel(status, errorBody),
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
