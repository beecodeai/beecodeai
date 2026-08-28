import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { resolveDbPath } from '../../db/database'
import { taskSessionsDir } from '../../services/task-paths'
import {
  readProcessIdentity,
  readSystemBootIdentity,
} from '../../session/message-store/process-identity'
import {
  planMessageStoreUpdates,
  type RepairRow,
  readRepairCandidateIds,
} from './history-repair-plan'
import { readGooseTools, readRuntimeSessionId, sha256 } from './history-repair-support'
import { decodeGooseSessionIdentity } from './session-identity'

interface RepairOptions {
  taskId: number
  sessionId: number
  apply: boolean
  daemonDbPath?: string
  gooseDbPath?: string
  messageStorePath?: string
  backupPath?: string
}

export interface GooseHistoryRepairReport {
  version: 1
  mode: 'dry-run' | 'apply'
  taskId: number
  sessionId: number
  runtimeSessionId: string
  gooseSchemaVersion: 15 | 16
  plannedRows: RepairRow[]
  appliedRows: number
  backup?: { fileName: string; sha256: string }
}

export function repairGooseHistory(options: RepairOptions): GooseHistoryRepairReport {
  assertPositiveInteger(options.taskId, 'taskId')
  assertPositiveInteger(options.sessionId, 'sessionId')
  const sessionsDir = taskSessionsDir(options.taskId)
  const daemonDbPath = options.daemonDbPath ?? resolveDbPath().dbPath
  const gooseDbPath = options.gooseDbPath ?? join(sessionsDir, 'goose/data/sessions/sessions.db')
  const messageStorePath =
    options.messageStorePath ?? join(sessionsDir, `${options.sessionId}.sqlite`)
  for (const path of [daemonDbPath, gooseDbPath, messageStorePath]) {
    if (!existsSync(path))
      throw new Error(`Required repair database does not exist: ${basename(path)}`)
  }

  const runtimeSessionId = readRuntimeSessionId(daemonDbPath, options.sessionId)
  const nativeSessionId = decodeGooseSessionIdentity(options.taskId, runtimeSessionId)
  const candidates = readRepairCandidateIds(messageStorePath)
  const { schemaVersion, tools } = readGooseTools(gooseDbPath, nativeSessionId, candidates)
  const updates = planMessageStoreUpdates(messageStorePath, tools)
  const report: GooseHistoryRepairReport = {
    version: 1,
    mode: options.apply ? 'apply' : 'dry-run',
    taskId: options.taskId,
    sessionId: options.sessionId,
    runtimeSessionId,
    gooseSchemaVersion: schemaVersion,
    plannedRows: updates.map(({ beforeContent: _before, afterContent: _after, ...row }) => row),
    appliedRows: 0,
  }
  if (!options.apply || updates.length === 0) return report

  const releaseLease = acquireRepairLease(messageStorePath)
  try {
    const source = new Database(messageStorePath, { readonly: true, strict: true })
    const serialized = source.serialize()
    source.close()
    const backupPath = options.backupPath ?? `${messageStorePath}.backup-${Date.now()}.sqlite`
    writeFileSync(backupPath, serialized, { flag: 'wx', mode: 0o600 })
    report.backup = { fileName: basename(backupPath), sha256: sha256(serialized) }

    const db = new Database(messageStorePath, { strict: true })
    try {
      const update = db.prepare('UPDATE messages SET content = ? WHERE seq = ? AND content = ?')
      const transaction = db.transaction(() => {
        for (const row of updates) {
          const result = update.run(row.afterContent, row.seq, row.beforeContent)
          if (result.changes !== 1)
            throw new Error(`Message row ${row.seq} changed after dry-run plan`)
        }
      })
      transaction.immediate()
      report.appliedRows = updates.length
    } finally {
      db.close()
    }
    return report
  } finally {
    releaseLease()
  }
}

function acquireRepairLease(messageStorePath: string): () => void {
  const leasePath = `${messageStorePath}.writer-lease`
  const ownerToken = randomUUID()
  let fd: number | undefined
  try {
    fd = openSync(leasePath, 'wx', 0o600)
    writeFileSync(
      fd,
      JSON.stringify({
        version: 1,
        bootId: readSystemBootIdentity(),
        pid: process.pid,
        starttime: readProcessIdentity(process.pid).starttime,
        ownerToken,
      }),
    )
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    throw new Error('Message Store has an active writer or maintenance lease', { cause: error })
  }
  closeSync(fd)
  return () => unlinkSync(leasePath)
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${label} must be a positive integer`)
}
