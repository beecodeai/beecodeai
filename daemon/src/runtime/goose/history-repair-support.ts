import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'

export interface NativeToolPair {
  request: Record<string, unknown>
  response: Record<string, unknown>
}

export function readRuntimeSessionId(daemonDbPath: string, sessionId: number): string {
  const db = new Database(daemonDbPath, { readonly: true, strict: true })
  try {
    assertColumns(db, 'sessionCheckpoints', [
      'sessionId',
      'runtimeSessionId',
      'lastConsumedEventId',
    ])
    const row = db
      .prepare('SELECT runtimeSessionId FROM sessionCheckpoints WHERE sessionId = ?')
      .get(sessionId) as { runtimeSessionId: unknown } | null
    if (!row || typeof row.runtimeSessionId !== 'string' || row.runtimeSessionId.length === 0) {
      throw new Error(`Session ${sessionId} has no unique Goose runtime checkpoint`)
    }
    return row.runtimeSessionId
  } finally {
    db.close()
  }
}

export function readGooseTools(
  gooseDbPath: string,
  runtimeSessionId: string,
  targetToolCallIds: ReadonlySet<string>,
): { schemaVersion: 15 | 16; tools: Map<string, NativeToolPair> } {
  const db = new Database(gooseDbPath, { readonly: true, strict: true })
  try {
    assertColumns(db, 'sessions', ['id'])
    assertColumns(db, 'messages', ['id', 'session_id', 'content_json'])
    assertColumns(db, 'schema_version', ['version'])
    const versionRow = db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as {
      version: unknown
    }
    if (versionRow.version !== 15 && versionRow.version !== 16) {
      throw new Error(`Unsupported Goose history schema version: ${String(versionRow.version)}`)
    }
    const sessionCount = db
      .prepare('SELECT COUNT(*) AS count FROM sessions WHERE id = ?')
      .get(runtimeSessionId) as { count: number }
    if (sessionCount.count !== 1) throw new Error('Goose native session is missing or ambiguous')

    const requests = new Map<string, Record<string, unknown>[]>()
    const responses = new Map<string, Record<string, unknown>[]>()
    const rows = db
      .prepare('SELECT content_json FROM messages WHERE session_id = ? ORDER BY id')
      .all(runtimeSessionId) as Array<{ content_json: string }>
    for (const row of rows) collectNativeToolFacts(row.content_json, requests, responses)

    const tools = new Map<string, NativeToolPair>()
    for (const id of targetToolCallIds) {
      const request = requests.get(id) ?? []
      const response = responses.get(id) ?? []
      if (request.length !== 1 || response.length !== 1) {
        throw new Error(`Goose toolCallId ${id} is missing or ambiguous`)
      }
      tools.set(id, { request: request[0], response: response[0] })
    }
    return { schemaVersion: versionRow.version, tools }
  } finally {
    db.close()
  }
}

function collectNativeToolFacts(
  json: string,
  requests: Map<string, Record<string, unknown>[]>,
  responses: Map<string, Record<string, unknown>[]>,
): void {
  const content = parseJson(json, 'Goose message content')
  if (!Array.isArray(content)) throw new Error('Goose message content is not an array')
  for (const item of content) {
    if (!isRecord(item) || (item.type !== 'toolRequest' && item.type !== 'toolResponse')) continue
    if (typeof item.id !== 'string' || item.id.length === 0) {
      throw new Error('Goose tool fact has no toolCallId')
    }
    const target = item.type === 'toolRequest' ? requests : responses
    const facts = target.get(item.id) ?? []
    facts.push(item)
    target.set(item.id, facts)
  }
}

export function assertColumns(db: Database, table: string, required: string[]): void {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
  const names = new Set(columns.map((column) => column.name))
  if (required.some((name) => !names.has(name))) throw new Error(`Unsupported ${table} schema`)
}

export function only<T>(values: T[] | undefined, label: string): T {
  if (values?.length !== 1) throw new Error(`${label} is missing or ambiguous`)
  return values[0]
}

export function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value)
  } catch (error) {
    throw new Error(`${label} is not valid JSON`, { cause: error })
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}
