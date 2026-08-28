import { Database } from 'bun:sqlite'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { repairGooseHistory } from '../../../src/runtime/goose/history-repair'
import {
  cleanupHistoryRepairFixtures,
  createHistoryRepairFixture as createFixture,
  prepareHistoryRepairFixtures,
  readNormalizedContents,
} from './history-repair-fixture'

beforeAll(prepareHistoryRepairFixtures)
afterEach(cleanupHistoryRepairFixtures)

describe('Goose history repair', () => {
  it('produces a deterministic dry-run plan without changing the message store', () => {
    const fixture = createFixture()
    const before = readFileSync(fixture.messageStorePath)

    const report = repairGooseHistory({
      taskId: 7,
      sessionId: 42,
      apply: false,
      ...fixture,
    })

    expect(report).toMatchObject({
      version: 1,
      mode: 'dry-run',
      taskId: 7,
      sessionId: 42,
      runtimeSessionId: fixture.runtimeSessionId,
      gooseSchemaVersion: 15,
      appliedRows: 0,
    })
    expect(report.plannedRows).toEqual([
      expect.objectContaining({ kind: 'tool_use', seq: 2, refSeq: 1, toolCallId: 'tool-1' }),
      expect.objectContaining({ kind: 'tool_result', seq: 4, refSeq: 3, toolCallId: 'tool-1' }),
    ])
    expect(report.plannedRows[0]).not.toHaveProperty('content')
    expect(Buffer.compare(before, readFileSync(fixture.messageStorePath))).toBe(0)
    expect(readNormalizedContents(fixture.messageStorePath)[1]).toContain('"content":""')
  })

  it('reads native history through a Task-scoped checkpoint identity', () => {
    const fixture = createFixture()
    const daemonDb = new Database(fixture.daemonDbPath)
    const scopedIdentity = `beecodeai-task:7:${fixture.runtimeSessionId}`
    daemonDb
      .prepare('UPDATE sessionCheckpoints SET runtimeSessionId = ? WHERE sessionId = ?')
      .run(scopedIdentity, 42)
    daemonDb.close()

    const report = repairGooseHistory({ taskId: 7, sessionId: 42, apply: false, ...fixture })

    expect(report.runtimeSessionId).toBe(scopedIdentity)
    expect(report.plannedRows).toHaveLength(2)
  })

  it('backs up and repairs the derived rows while preserving raw rows and sequence links', () => {
    const fixture = createFixture()
    const beforeDb = new Database(fixture.messageStorePath, { readonly: true })
    const beforeRows = beforeDb
      .prepare('SELECT seq, kind, refSeq, content FROM messages ORDER BY seq')
      .all()
    beforeDb.close()

    const report = repairGooseHistory({ taskId: 7, sessionId: 42, apply: true, ...fixture })

    expect(report.appliedRows).toBe(2)
    expect(report.backup?.fileName).toMatch(/^42\.sqlite\.backup-\d+\.sqlite$/)
    expect(report.backup?.sha256).toMatch(/^[a-f0-9]{64}$/)
    const afterDb = new Database(fixture.messageStorePath, { readonly: true })
    const afterRows = afterDb
      .prepare('SELECT seq, kind, refSeq, content FROM messages ORDER BY seq')
      .all()
    afterDb.close()
    expect(afterRows.map(({ seq, kind, refSeq }) => ({ seq, kind, refSeq }))).toEqual(
      beforeRows.map(({ seq, kind, refSeq }) => ({ seq, kind, refSeq })),
    )
    expect(afterRows.filter((row) => row.kind === 'raw')).toEqual(
      beforeRows.filter((row) => row.kind === 'raw'),
    )
    const normalized = readNormalizedContents(fixture.messageStorePath)
    expect(normalized[0]).toContain('"name":"Bash"')
    expect(normalized[1]).toContain('repaired output')

    const second = repairGooseHistory({ taskId: 7, sessionId: 42, apply: true, ...fixture })
    expect(second.plannedRows).toEqual([])
    expect(second.appliedRows).toBe(0)
    expect(second.backup).toBeUndefined()
  })

  it('refuses an active Message Store writer before creating a backup', () => {
    const fixture = createFixture()
    writeFileSync(`${fixture.messageStorePath}.writer-lease`, '{}')

    expect(() => repairGooseHistory({ taskId: 7, sessionId: 42, apply: true, ...fixture })).toThrow(
      /active writer or maintenance lease/,
    )
    expect(existsSync(`${fixture.messageStorePath}.backup-${Date.now()}.sqlite`)).toBe(false)
  })

  it('fails closed on an unsupported Goose schema', () => {
    const fixture = createFixture()
    const gooseDb = new Database(fixture.gooseDbPath)
    gooseDb.prepare('INSERT INTO schema_version (version) VALUES (?)').run(17)
    gooseDb.close()

    expect(() =>
      repairGooseHistory({ taskId: 7, sessionId: 42, apply: false, ...fixture }),
    ).toThrow('Unsupported Goose history schema version: 17')
  })

  it('fails closed when a Goose response is ambiguous', () => {
    const fixture = createFixture()
    const gooseDb = new Database(fixture.gooseDbPath)
    const response = gooseDb
      .prepare("SELECT * FROM messages WHERE role = 'user' LIMIT 1")
      .get() as Record<string, unknown>
    gooseDb
      .prepare(
        'INSERT INTO messages (session_id, role, content_json, created_timestamp) VALUES (?, ?, ?, ?)',
      )
      .run(response.session_id, response.role, response.content_json, 3)
    gooseDb.close()

    expect(() =>
      repairGooseHistory({ taskId: 7, sessionId: 42, apply: false, ...fixture }),
    ).toThrow('Goose toolCallId tool-1 is missing or ambiguous')
  })

  it('ignores an unrelated pending native tool call outside the repair candidates', () => {
    const fixture = createFixture()
    const gooseDb = new Database(fixture.gooseDbPath)
    gooseDb
      .prepare(
        'INSERT INTO messages (session_id, role, content_json, created_timestamp) VALUES (?, ?, ?, ?)',
      )
      .run(
        fixture.runtimeSessionId,
        'assistant',
        JSON.stringify([
          {
            type: 'toolRequest',
            id: 'pending-unrelated',
            toolCall: {
              status: 'success',
              value: { name: 'shell', arguments: { command: 'sleep 300' } },
            },
            _meta: { goose_extension: 'developer' },
          },
        ]),
        3,
      )
    gooseDb.close()

    const report = repairGooseHistory({ taskId: 7, sessionId: 42, apply: false, ...fixture })

    expect(report.plannedRows).toHaveLength(2)
  })

  it('does not write when backup creation fails', () => {
    const fixture = createFixture()
    const before = readFileSync(fixture.messageStorePath)

    expect(() =>
      repairGooseHistory({
        taskId: 7,
        sessionId: 42,
        apply: true,
        backupPath: fixture.messageStorePath,
        ...fixture,
      }),
    ).toThrow()
    expect(Buffer.compare(before, readFileSync(fixture.messageStorePath))).toBe(0)
    expect(existsSync(`${fixture.messageStorePath}.writer-lease`)).toBe(false)
  })

  it('rolls back all updates when the repair transaction fails', () => {
    const fixture = createFixture()
    const before = readNormalizedContents(fixture.messageStorePath)
    const store = new Database(fixture.messageStorePath)
    store.exec(`
      CREATE TRIGGER reject_result_repair
      BEFORE UPDATE OF content ON messages
      WHEN OLD.seq = 4
      BEGIN SELECT RAISE(ABORT, 'REPAIR_CANARY'); END;
    `)
    store.close()

    expect(() => repairGooseHistory({ taskId: 7, sessionId: 42, apply: true, ...fixture })).toThrow(
      'REPAIR_CANARY',
    )
    expect(readNormalizedContents(fixture.messageStorePath)).toEqual(before)
    expect(existsSync(`${fixture.messageStorePath}.writer-lease`)).toBe(false)
  })
})
