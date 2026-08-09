export interface SessionContext {
  daemonUrl: string
  agentId: string
  taskId: string
}

let currentSessionContext: SessionContext | null = null

export function encodeSessionContext(context: SessionContext): string {
  return Buffer.from(JSON.stringify(context), 'utf8').toString('base64url')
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

  const { daemonUrl, agentId, taskId } = value as Record<string, unknown>
  if (typeof daemonUrl !== 'string' || !daemonUrl.trim()) {
    throw new Error('--session-context.daemonUrl 必须是非空字符串')
  }
  if (typeof agentId !== 'string' || !agentId.trim()) {
    throw new Error('--session-context.agentId 必须是非空字符串')
  }
  if (typeof taskId !== 'string' || !taskId.trim()) {
    throw new Error('--session-context.taskId 必须是非空字符串')
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(daemonUrl)
  } catch {
    throw new Error('--session-context.daemonUrl 必须是有效的 HTTP(S) URL')
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.search || parsedUrl.hash) {
    throw new Error('--session-context.daemonUrl 必须是无 query/hash 的 HTTP(S) URL')
  }

  return {
    daemonUrl: daemonUrl.replace(/\/+$/, ''),
    agentId,
    taskId,
  }
}

export function initializeSessionContext(encoded?: string): void {
  currentSessionContext = null
  if (encoded !== undefined) currentSessionContext = parseSessionContext(encoded)
}

export function getSessionContext(): SessionContext | null {
  return currentSessionContext
}
