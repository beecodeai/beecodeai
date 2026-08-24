const SENSITIVE_FIELD =
  /(?:^query$|^match$|api[_-]?key|auth[_-]?token|access[_-]?token|password|secret|envText|content|bytes|session[_-]?context|candidatePath|canonicalPath|\benv\b)/i
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      SENSITIVE_FIELD.test(key) ? '[REDACTED]' : redact(item),
    ]),
  )
}
export function logHttp(
  requestId: string,
  direction: 'in' | 'out',
  path: string,
  body: unknown,
  status?: number,
): void {
  console.log(
    JSON.stringify({
      level: 'info',
      requestId: requestId,
      http: direction,
      path,
      ...(status === undefined ? {} : { status }),
      body: redact(body),
    }),
  )
}
