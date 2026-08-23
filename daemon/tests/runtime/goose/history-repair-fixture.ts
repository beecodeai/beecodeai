import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { SessionMessageWriter } from '../../../src/session/message-store/sqlite-store'

const testRoot = join(process.cwd(), 'tmp')
const dirs: string[] = []

export function prepareHistoryRepairFixtures(): void {
  mkdirSync(testRoot, { recursive: true })
}

export function cleanupHistoryRepairFixtures(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export function createHistoryRepairFixture() {
  const dir = mkdtempSync(join(testRoot, 'goose-history-repair-'))
  dirs.push(dir)
  const daemonDbPath = join(dir, 'daemon.sqlite')
  const gooseDbPath = join(dir, 'sessions.db')
  const messageStorePath = join(dir, '42.sqlite')
  const runtimeSessionId = 'goose-native-42'

  const daemonDb = new Database(daemonDbPath)
  daemonDb.exec(`
    CREATE TABLE sessionCheckpoints (
      sessionId INTEGER PRIMARY KEY NOT NULL,
      runtimeSessionId TEXT,
      lastConsumedEventId INTEGER DEFAULT 0 NOT NULL
    );
  `)
  daemonDb.prepare('INSERT INTO sessionCheckpoints VALUES (?, ?, ?)').run(42, runtimeSessionId, 0)
  daemonDb.close()

  const gooseDb = new Database(gooseDbPath)
  gooseDb.exec(`
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TIMESTAMP);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT NOT NULL);
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content_json TEXT NOT NULL,
      created_timestamp INTEGER NOT NULL,
      timestamp TIMESTAMP,
      tokens INTEGER,
      metadata_json TEXT
    );
  `)
  gooseDb.prepare('INSERT INTO schema_version (version) VALUES (?)').run(15)
  gooseDb.prepare('INSERT INTO sessions (id, working_dir) VALUES (?, ?)').run(runtimeSessionId, dir)
  insertNativeToolHistory(gooseDb, runtimeSessionId)
  gooseDb.close()

  writeEmptyBeeToolHistory(messageStorePath)
  return { daemonDbPath, gooseDbPath, messageStorePath, runtimeSessionId }
}

export function readNormalizedContents(messageStorePath: string): string[] {
  const db = new Database(messageStorePath, { readonly: true })
  const rows = db
    .prepare("SELECT content FROM messages WHERE kind = 'normalized' ORDER BY seq")
    .all() as Array<{ content: string }>
  db.close()
  return rows.map((row) => row.content)
}

function insertNativeToolHistory(db: Database, runtimeSessionId: string): void {
  const insert = db.prepare(
    'INSERT INTO messages (session_id, role, content_json, created_timestamp) VALUES (?, ?, ?, ?)',
  )
  insert.run(
    runtimeSessionId,
    'assistant',
    JSON.stringify([
      {
        type: 'toolRequest',
        id: 'tool-1',
        toolCall: {
          status: 'success',
          value: { name: 'shell', arguments: { command: 'printf repaired' } },
        },
        _meta: { goose_extension: 'developer' },
      },
    ]),
    1,
  )
  insert.run(
    runtimeSessionId,
    'user',
    JSON.stringify([
      {
        type: 'toolResponse',
        id: 'tool-1',
        toolResult: {
          status: 'success',
          value: {
            content: [{ type: 'text', text: 'repaired output' }],
            isError: false,
          },
        },
      },
    ]),
    2,
  )
}

function writeEmptyBeeToolHistory(messageStorePath: string): void {
  const writer = new SessionMessageWriter(42, messageStorePath)
  writer.append(
    {
      runtimeType: 'goose',
      kind: 'raw',
      contentType: 'durable_event',
      refSeq: null,
      content: JSON.stringify({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'shell · printf repaired',
        rawInput: { command: 'printf repaired' },
        _meta: { goose: { toolCall: { extensionName: 'developer', toolName: 'shell' } } },
      }),
    },
    [
      {
        runtimeType: 'goose',
        kind: 'normalized',
        contentType: 'sdk_message',
        refSeq: null,
        content: JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'tool-1',
                name: 'shell · printf repaired',
                input: { command: 'printf repaired' },
              },
            ],
          },
          parent_tool_use_id: null,
        }),
      },
    ],
  )
  writer.append(
    {
      runtimeType: 'goose',
      kind: 'raw',
      contentType: 'durable_event',
      refSeq: null,
      content: JSON.stringify({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        content: [],
      }),
    },
    [
      {
        runtimeType: 'goose',
        kind: 'normalized',
        contentType: 'sdk_message',
        refSeq: null,
        content: JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: '', is_error: false }],
          },
          parent_tool_use_id: null,
        }),
      },
    ],
  )
  writer.close()
}
