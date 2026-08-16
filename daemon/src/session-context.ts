export interface SessionContext {
  serverUrl: string
  daemonUrl: string
  sessionId: number
  agentId: number
  taskId: number
}

let currentSessionContext: SessionContext | null = null

export function encodeSessionContext(context: SessionContext): string {
  return Buffer.from(JSON.stringify(context), 'utf8').toString('base64url')
}

function parseHttpBaseUrl(field: 'serverUrl' | 'daemonUrl', raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`--session-context.${field} 必须是非空字符串`)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`--session-context.${field} 必须是有效的 HTTP(S) URL`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`--session-context.${field} 必须是有效的 HTTP(S) URL`)
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`--session-context.${field} 必须是无 query/hash 的 HTTP(S) URL`)
  }
  return raw.replace(/\/+$/, '')
}

function requirePositiveId(field: 'sessionId' | 'agentId', raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new Error(`--session-context.${field} 必须是正整数`)
  }
  return raw
}

function requirePositiveTaskId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new Error('--session-context.taskId 必须是正整数')
  }
  return raw
}

export function parseSessionContext(encoded: string): SessionContext {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error('--session-context 必须是有效的 base64url')
  }

  let value: unknown
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    throw new Error('--session-context 必须包含有效的 JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('--session-context 必须是 JSON 对象')
  }

  const record = value as Record<string, unknown>
  const allowed = new Set(['serverUrl', 'daemonUrl', 'sessionId', 'agentId', 'taskId'])
  const unknown = Object.keys(record).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    throw new Error(`--session-context 包含未知字段: ${unknown.join(', ')}`)
  }

  return {
    serverUrl: parseHttpBaseUrl('serverUrl', record.serverUrl),
    daemonUrl: parseHttpBaseUrl('daemonUrl', record.daemonUrl),
    sessionId: requirePositiveId('sessionId', record.sessionId),
    agentId: requirePositiveId('agentId', record.agentId),
    taskId: requirePositiveTaskId(record.taskId),
  }
}

export function initializeSessionContext(encoded?: string): void {
  currentSessionContext = null
  if (encoded !== undefined) currentSessionContext = parseSessionContext(encoded)
}

export function getSessionContext(): SessionContext | null {
  return currentSessionContext
}
