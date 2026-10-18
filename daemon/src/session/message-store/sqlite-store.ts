/**
 * message-store/sqlite-store — per-session SQLite 消息存储实现
 *
 * 每个 session 一个独立 SQLite 文件，落在 tasks/{taskId}/sessions/{sessionId}.sqlite。
 * 使用 bun:sqlite（同步 API），WAL + synchronous=NORMAL。
 * 不进 drizzle/migration，用 CREATE TABLE IF NOT EXISTS 自举。
 */

import { Database, type SQLQueryBindings, type Statement } from 'bun:sqlite'
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  AppendEntry,
  AppendResult,
  ListNormalizedPageParams,
  ListNormalizedPageResult,
  ListNormalizedRangeParams,
  ListNormalizedRangeResult,
  NormalizedAppendEntry,
} from './interface'
import { readProcessIdentity, readSystemBootIdentity } from './process-identity'
import { MESSAGES_INDEXES_DDL, MESSAGES_TABLE_DDL } from './schema'
import type { NormalizedSessionMessage, SessionMessage } from './types'

// ─── Store 行类型 ─────────────────────────────────────────────────────

interface MessageRow {
  seq: number
  createdAt: number
  runtimeType: string
  kind: string
  contentType: string
  refSeq: number | null
  content: string
}

// ─── 辅助函数 ─────────────────────────────────────────────────────────

function rowToSessionMessage(row: MessageRow, sessionId: number): SessionMessage {
  let content: unknown
  try {
    content = JSON.parse(row.content)
  } catch {
    content = row.content
  }

  return {
    sessionId,
    runtimeType: row.runtimeType,
    seq: row.seq,
    kind: row.kind as 'raw' | 'normalized',
    contentType: row.contentType as SessionMessage['contentType'],
    refSeq: row.refSeq,
    content,
    createdAt: row.createdAt,
  }
}

// ─── Writer-private SQLite implementation ──────────────────────────────

/**
 * 打开可写的 per-session SQLite。
 *
 * Session close 后立即重开时，新连接可能撞上旧连接的 WAL 恢复：
 * - `PRAGMA busy_timeout` 让普通 `SQLITE_BUSY` / 大部分锁竞争等待而不是立刻失败；
 * - 但 `SQLITE_BUSY_RECOVERY`（errno 261，另一进程正在做 crash 后 WAL 恢复）在部分
 *   SQLite 版本上不被 busy handler 覆盖，所以再做同步重试兜底。
 *
 * 总时长显式上界：每次尝试的 `busy_timeout` 收紧到不超过剩余预算，最多
 * `BUSY_OPEN_TOTAL_BUDGET_MS`（默认 15s）。重试仍失败才向上抛，让 Worker startup
 * 明确失败而不是静默降级。
 */
const BUSY_OPEN_RETRIES = 3
const BUSY_OPEN_RETRY_DELAY_MS = 200
const BUSY_OPEN_TOTAL_BUDGET_MS = 15_000

export function openSessionDatabase(dbPath: string, busyTimeoutMs: number): Database {
  const deadline = Date.now() + BUSY_OPEN_TOTAL_BUDGET_MS
  let lastError: unknown
  for (let attempt = 1; attempt <= BUSY_OPEN_RETRIES; attempt++) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    let db: Database | undefined
    try {
      db = new Database(dbPath, { strict: true })
      // 单次等待不超过总预算剩余量，保证真实上界是 BUSY_OPEN_TOTAL_BUDGET_MS。
      db.exec(`PRAGMA busy_timeout = ${Math.min(busyTimeoutMs, remaining)};`)
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
      return db
    } catch (error) {
      try {
        db?.close()
      } catch {
        // best-effort
      }
      lastError = error
      const code = (error as { code?: unknown }).code
      const isBusy = typeof code === 'string' && code.startsWith('SQLITE_BUSY')
      if (!isBusy || attempt === BUSY_OPEN_RETRIES) throw error
      Bun.sleepSync(Math.min(BUSY_OPEN_RETRY_DELAY_MS, Math.max(0, deadline - Date.now())))
    }
  }
  throw lastError
}

class SessionSqliteStore {
  private db: Database
  private readonly sessionId: number

  private readonly insertStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly listNormalizedAfterStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly listNormalizedPageStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly listAfterStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly maxSeqStmt: Statement<unknown, SQLQueryBindings[]>

  constructor(sessionId: number, dbPath: string, busyTimeoutMs = 5000) {
    this.sessionId = sessionId

    // 确保目录存在
    const dir = dirname(dbPath)
    mkdirSync(dir, { recursive: true })

    // 先设置 busy_timeout 再切 journal_mode：Session close 后立即重开时，新连接可能
    // 撞上旧连接的 WAL 恢复锁；默认 busy_timeout=0 会立刻抛 SQLITE_BUSY_RECOVERY，
    // 让 Worker startup 失败。与只读 SessionMessageReader 的做法一致（其默认 250ms）。
    this.db = openSessionDatabase(dbPath, busyTimeoutMs)

    // 自举建表
    this.db.exec(MESSAGES_TABLE_DDL)
    this.db.exec(MESSAGES_INDEXES_DDL)

    // 预编译 statements
    this.insertStmt = this.db.prepare(/* sql */ `
      INSERT INTO messages (createdAt, runtimeType, kind, contentType, refSeq, content)
      VALUES (@createdAt, @runtimeType, @kind, @contentType, @refSeq, @content)
    `)

    this.listNormalizedAfterStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages
      WHERE kind = 'normalized' AND seq > @afterSeq
      ORDER BY seq ASC
    `)

    this.listNormalizedPageStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages
      WHERE kind = 'normalized' AND seq < @beforeSeq
      ORDER BY seq DESC
      LIMIT @limit
    `)

    this.listAfterStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages
      WHERE seq > @afterSeq AND seq <= @throughSeq
      ORDER BY seq ASC
    `)

    this.maxSeqStmt = this.db.prepare(/* sql */ `
      SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages
    `)
  }

  // ─── append ───────────────────────────────────────────────────────

  append(raw: AppendEntry, normalized: NormalizedAppendEntry[]): AppendResult {
    const txn = this.db.transaction(() => {
      const createdAt = Date.now()

      // 写 raw 行
      const rawResult = this.insertStmt.run({
        createdAt: raw.createdAt ?? createdAt,
        runtimeType: raw.runtimeType,
        kind: raw.kind,
        contentType: raw.contentType,
        refSeq: raw.refSeq ?? null,
        content: raw.content,
      })
      const rawSeq = Number(rawResult.lastInsertRowid)

      // 写 normalized 行（refSeq 指向 raw）
      const normalizedSeqs: number[] = []
      const normalizedMessages: NormalizedSessionMessage[] = []
      for (const n of normalized) {
        const normalizedCreatedAt = n.createdAt ?? createdAt
        const result = this.insertStmt.run({
          createdAt: normalizedCreatedAt,
          runtimeType: n.runtimeType,
          kind: n.kind,
          contentType: n.contentType,
          refSeq: rawSeq,
          content: n.content,
        })
        const seq = Number(result.lastInsertRowid)
        normalizedSeqs.push(seq)
        normalizedMessages.push(
          rowToSessionMessage(
            {
              seq,
              createdAt: normalizedCreatedAt,
              runtimeType: n.runtimeType,
              kind: 'normalized',
              contentType: n.contentType,
              refSeq: rawSeq,
              content: n.content,
            },
            this.sessionId,
          ) as NormalizedSessionMessage,
        )
      }

      return {
        rawSeq,
        normalizedSeqs,
        normalizedMessages,
        committedThrough: normalizedSeqs.at(-1) ?? rawSeq,
      }
    })

    return txn()
  }

  // ─── 查询 ─────────────────────────────────────────────────────────

  listNormalizedAfter(afterSeq: number): NormalizedSessionMessage[] {
    const rows = this.listNormalizedAfterStmt.all({ afterSeq }) as MessageRow[]
    return rows.map((row) => rowToSessionMessage(row, this.sessionId) as NormalizedSessionMessage)
  }

  listAfter(afterSeq: number, throughSeq: number): SessionMessage[] {
    const rows = this.listAfterStmt.all({ afterSeq, throughSeq }) as MessageRow[]
    return rows.map((row) => rowToSessionMessage(row, this.sessionId))
  }

  listNormalizedPage(params: ListNormalizedPageParams): ListNormalizedPageResult {
    const { beforeSeq, limit } = params
    const effectiveLimit = limit + 1 // 多取一条判断 hasMore
    const rows = this.listNormalizedPageStmt.all({
      beforeSeq,
      limit: effectiveLimit,
    }) as MessageRow[]

    const hasMore = rows.length > limit
    if (hasMore) {
      rows.pop()
    }

    // 结果是 desc 序，反转为 asc 序
    rows.reverse()

    const messages = rows.map(
      (row) => rowToSessionMessage(row, this.sessionId) as NormalizedSessionMessage,
    )
    return { messages, hasMore }
  }

  maxSeq(): number {
    const row = this.maxSeqStmt.get() as { max_seq: number }
    return row.max_seq
  }

  // ─── 生命周期 ─────────────────────────────────────────────────────

  close(): void {
    this.insertStmt.finalize()
    this.listNormalizedAfterStmt.finalize()
    this.listNormalizedPageStmt.finalize()
    this.listAfterStmt.finalize()
    this.maxSeqStmt.finalize()
    this.db.close()
  }
}

/**
 * The writable facade. A lease is acquired before opening SQLite so a second
 * process cannot become a concurrent writer for the same session file.
 */
export class SessionMessageWriter {
  private readonly store: SessionSqliteStore
  private readonly leasePath: string
  private readonly ownerToken: string
  private closed = false

  constructor(sessionId: number, dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true })
    this.leasePath = `${dbPath}.writer-lease`
    this.ownerToken = crypto.randomUUID()
    this.acquireLease()

    try {
      this.store = new SessionSqliteStore(sessionId, dbPath)
    } catch (error) {
      this.releaseLease()
      throw error
    }
  }

  append(raw: AppendEntry, normalized: NormalizedAppendEntry[]): AppendResult {
    this.assertOpen()
    return this.store.append(raw, normalized)
  }

  close(): void {
    if (this.closed) return
    this.store.close()
    this.releaseLease()
    this.closed = true
  }

  private acquireLease(): void {
    try {
      this.createLease()
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
    }

    const lease = this.readLease()
    if (!this.isStaleLease(lease)) {
      throw new Error(`message writer lease is held: ${this.leasePath}`)
    }
    unlinkSync(this.leasePath)
    try {
      this.createLease()
    } catch (error) {
      throw new Error(`message writer lease handoff raced: ${this.leasePath}`, { cause: error })
    }
  }

  private createLease(): void {
    let fd: number | undefined
    try {
      fd = openSync(this.leasePath, 'wx', 0o600)
      writeFileSync(fd, JSON.stringify(this.leasePayload()))
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  private leasePayload(): WriterLease {
    return {
      version: 1,
      bootId: readSystemBootIdentity(),
      pid: process.pid,
      starttime: readProcessIdentity(process.pid).starttime,
      ownerToken: this.ownerToken,
    }
  }

  private readLease(): WriterLease {
    let value: unknown
    try {
      value = JSON.parse(readFileSync(this.leasePath, 'utf8'))
    } catch (error) {
      throw new Error(`message writer lease is unreadable: ${this.leasePath}`, { cause: error })
    }
    if (!isWriterLease(value)) {
      throw new Error(`message writer lease is invalid: ${this.leasePath}`)
    }
    return value
  }

  private isStaleLease(lease: WriterLease): boolean {
    const bootId = readSystemBootIdentity()
    if (lease.bootId !== bootId) return true
    try {
      const processIdentity = readProcessIdentity(lease.pid)
      return processIdentity.state === 'Z' || processIdentity.starttime !== lease.starttime
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw new Error(`cannot verify message writer lease owner: ${this.leasePath}`, {
        cause: error,
      })
    }
  }

  private releaseLease(): void {
    const lease = this.readLease()
    if (lease.ownerToken !== this.ownerToken) {
      throw new Error(`message writer lease owner changed before close: ${this.leasePath}`)
    }
    unlinkSync(this.leasePath)
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('message writer is closed')
  }
}

interface WriterLease {
  version: 1
  bootId: string
  pid: number
  starttime: number
  ownerToken: string
}

function isWriterLease(value: unknown): value is WriterLease {
  if (value === null || typeof value !== 'object') return false
  const lease = value as Record<string, unknown>
  return (
    lease.version === 1 &&
    typeof lease.bootId === 'string' &&
    typeof lease.pid === 'number' &&
    Number.isSafeInteger(lease.pid) &&
    lease.pid > 0 &&
    typeof lease.starttime === 'number' &&
    Number.isSafeInteger(lease.starttime) &&
    lease.starttime >= 0 &&
    typeof lease.ownerToken === 'string' &&
    lease.ownerToken.length > 0
  )
}

/** Strict read-only facade. It never creates schema, directories, or WAL state. */
export class SessionMessageReader {
  private readonly db: Database
  private readonly sessionId: number
  private readonly listNormalizedAfterStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly listAfterStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly listAfterUnboundedStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly listControlFactsStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly listNormalizedPageStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly listNormalizedRangeStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly maxSeqStmt: Statement<unknown, SQLQueryBindings[]>
  private readonly countCompactionsStmt: Statement<unknown, SQLQueryBindings[]>

  constructor(sessionId: number, dbPath: string, busyTimeoutMs = 250) {
    this.sessionId = sessionId
    this.db = new Database(dbPath, { readonly: true, strict: true })
    this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    this.listNormalizedAfterStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages WHERE kind = 'normalized' AND seq > ? ORDER BY seq ASC
    `)
    this.listAfterStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages WHERE seq > ? AND seq <= ? ORDER BY seq ASC
    `)
    this.listAfterUnboundedStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages WHERE seq > ? ORDER BY seq ASC
    `)
    // 恢复分类只需要 raw control_fact；直接收窄到索引（idx_messages_kind_seq）后
    // 再筛 contentType，避免把整份会话（含大块 sdk_message）读进内存 JSON.parse。
    this.listControlFactsStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages WHERE kind = 'raw' AND contentType = 'control_fact' AND seq > ? ORDER BY seq ASC
    `)
    this.listNormalizedPageStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages WHERE kind = 'normalized' AND seq < ? ORDER BY seq DESC LIMIT ?
    `)
    this.listNormalizedRangeStmt = this.db.prepare(/* sql */ `
      SELECT seq, createdAt, runtimeType, kind, contentType, refSeq, content
      FROM messages
      WHERE kind = 'normalized' AND seq > ? AND (? IS NULL OR seq < ?)
      ORDER BY seq ASC LIMIT ?
    `)
    this.maxSeqStmt = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages')
    // 老 store 可能尚无该部分索引（索引由 writer 打开时自举创建）；readonly reader 不能建索引。
    // 先查 sqlite_master：有索引才用 INDEXED BY 强制命中（性能），没有则退化为普通查询（正确性不受影响）。
    const indexProbe = this.db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type='index' AND name='idx_messages_compaction'",
    )
    let hasCompactionIndex: boolean
    try {
      hasCompactionIndex = indexProbe.get() !== null
    } finally {
      indexProbe.finalize()
    }
    this.countCompactionsStmt = this.db.prepare(
      'SELECT COUNT(*) AS n FROM messages' +
        (hasCompactionIndex ? ' INDEXED BY idx_messages_compaction' : '') +
        " WHERE kind='normalized' AND contentType='sdk_message' AND json_extract(content,'$.subtype')='context_compaction'",
    )
  }

  listNormalizedAfter(afterSeq: number): NormalizedSessionMessage[] {
    const rows = this.listNormalizedAfterStmt.all(afterSeq) as MessageRow[]
    return rows.map((row) => rowToSessionMessage(row, this.sessionId) as NormalizedSessionMessage)
  }

  listAfter(afterSeq: number, throughSeq: number): SessionMessage[] {
    const rows = this.listAfterStmt.all(afterSeq, throughSeq) as MessageRow[]
    return rows.map((row) => rowToSessionMessage(row, this.sessionId))
  }

  listAfterUnbounded(afterSeq: number): SessionMessage[] {
    const rows = this.listAfterUnboundedStmt.all(afterSeq) as MessageRow[]
    return rows.map((row) => rowToSessionMessage(row, this.sessionId))
  }

  /** 只读 raw control_fact 行，供重启恢复分类使用。 */
  listControlFacts(afterSeq: number): SessionMessage[] {
    const rows = this.listControlFactsStmt.all(afterSeq) as MessageRow[]
    return rows.map((row) => rowToSessionMessage(row, this.sessionId))
  }

  listNormalizedPage(params: ListNormalizedPageParams): ListNormalizedPageResult {
    const rows = this.listNormalizedPageStmt.all(params.beforeSeq, params.limit + 1) as MessageRow[]
    const hasMore = rows.length > params.limit
    if (hasMore) rows.pop()
    rows.reverse()
    return {
      messages: rows.map(
        (row) => rowToSessionMessage(row, this.sessionId) as NormalizedSessionMessage,
      ),
      hasMore,
    }
  }

  listNormalizedRange(params: ListNormalizedRangeParams): ListNormalizedRangeResult {
    const rows = this.listNormalizedRangeStmt.all(
      params.afterSeq,
      params.beforeSeq ?? null,
      params.beforeSeq ?? null,
      params.limit + 1,
    ) as MessageRow[]
    const hasMore = rows.length > params.limit
    if (hasMore) rows.pop()
    return {
      messages: rows.map(
        (row) => rowToSessionMessage(row, this.sessionId) as NormalizedSessionMessage,
      ),
      hasMore,
    }
  }

  maxSeq(): number {
    return (this.maxSeqStmt.get() as { max_seq: number }).max_seq
  }

  /** 本会话已成功压缩次数（物化时重建计数用）。 */
  countCompactions(): number {
    return (this.countCompactionsStmt.get() as { n: number }).n
  }

  close(): void {
    this.listNormalizedAfterStmt.finalize()
    this.listAfterStmt.finalize()
    this.listAfterUnboundedStmt.finalize()
    this.listControlFactsStmt.finalize()
    this.listNormalizedPageStmt.finalize()
    this.listNormalizedRangeStmt.finalize()
    this.maxSeqStmt.finalize()
    this.countCompactionsStmt.finalize()
    this.db.close()
  }
}
