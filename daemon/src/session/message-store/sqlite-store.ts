/**
 * message-store/sqlite-store — per-session SQLite 消息存储实现
 *
 * 每个 session 一个独立 SQLite 文件，落在 tasks/{taskId}/sessions/{sessionId}.sqlite。
 * 使用 better-sqlite3（同步 API），WAL + synchronous=NORMAL。
 * 不进 drizzle/migration，用 CREATE TABLE IF NOT EXISTS 自举。
 */

import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import type {
  AppendEntry,
  AppendResult,
  IMessageStore,
  ListNormalizedPageParams,
  ListNormalizedPageResult,
  NormalizedAppendEntry,
} from './interface'
import { MESSAGES_INDEXES_DDL, MESSAGES_TABLE_DDL } from './schema'
import type { NormalizedSessionMessage, SessionMessage } from './types'

// ─── Store 行类型 ─────────────────────────────────────────────────────

interface MessageRow {
  seq: number
  created_at: number
  runtime_type: string
  kind: string
  content_type: string
  ref_seq: number | null
  content: string
}

// ─── 辅助函数 ─────────────────────────────────────────────────────────

function rowToSessionMessage(row: MessageRow, sessionId: string): SessionMessage {
  let content: unknown
  try {
    content = JSON.parse(row.content)
  } catch {
    content = row.content
  }

  return {
    sessionId,
    runtimeType: row.runtime_type,
    seq: row.seq,
    kind: row.kind as 'raw' | 'normalized',
    contentType: row.content_type as SessionMessage['contentType'],
    refSeq: row.ref_seq,
    content,
    createdAt: row.created_at,
  }
}

// ─── SessionSqliteStore ────────────────────────────────────────────────

export class SessionSqliteStore implements IMessageStore {
  private db: Database.Database
  private readonly sessionId: string

  private readonly insertStmt: Database.Statement
  private readonly listNormalizedAfterStmt: Database.Statement
  private readonly listNormalizedPageStmt: Database.Statement
  private readonly listAfterStmt: Database.Statement
  private readonly maxSeqStmt: Database.Statement

  constructor(sessionId: string, dbPath: string) {
    this.sessionId = sessionId

    // 确保目录存在
    const dir = dirname(dbPath)
    mkdirSync(dir, { recursive: true })

    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')

    // 自举建表
    this.db.exec(MESSAGES_TABLE_DDL)
    this.db.exec(MESSAGES_INDEXES_DDL)

    // 预编译 statements
    this.insertStmt = this.db.prepare(/* sql */ `
      INSERT INTO messages (created_at, runtime_type, kind, content_type, ref_seq, content)
      VALUES (@created_at, @runtime_type, @kind, @content_type, @ref_seq, @content)
    `)

    this.listNormalizedAfterStmt = this.db.prepare(/* sql */ `
      SELECT seq, created_at, runtime_type, kind, content_type, ref_seq, content
      FROM messages
      WHERE kind = 'normalized' AND seq > @afterSeq
      ORDER BY seq ASC
    `)

    this.listNormalizedPageStmt = this.db.prepare(/* sql */ `
      SELECT seq, created_at, runtime_type, kind, content_type, ref_seq, content
      FROM messages
      WHERE kind = 'normalized' AND seq < @beforeSeq
      ORDER BY seq DESC
      LIMIT @limit
    `)

    this.listAfterStmt = this.db.prepare(/* sql */ `
      SELECT seq, created_at, runtime_type, kind, content_type, ref_seq, content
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
        created_at: raw.createdAt ?? createdAt,
        runtime_type: raw.runtimeType,
        kind: raw.kind,
        content_type: raw.contentType,
        ref_seq: raw.refSeq ?? null,
        content: raw.content,
      })
      const rawSeq = Number(rawResult.lastInsertRowid)

      // 写 normalized 行（ref_seq 指向 raw）
      const normalizedSeqs: number[] = []
      const normalizedMessages: NormalizedSessionMessage[] = []
      for (const n of normalized) {
        const normalizedCreatedAt = n.createdAt ?? createdAt
        const result = this.insertStmt.run({
          created_at: normalizedCreatedAt,
          runtime_type: n.runtimeType,
          kind: n.kind,
          content_type: n.contentType,
          ref_seq: rawSeq,
          content: n.content,
        })
        const seq = Number(result.lastInsertRowid)
        normalizedSeqs.push(seq)
        normalizedMessages.push(
          rowToSessionMessage(
            {
              seq,
              created_at: normalizedCreatedAt,
              runtime_type: n.runtimeType,
              kind: 'normalized',
              content_type: n.contentType,
              ref_seq: rawSeq,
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
    try {
      this.db.close()
    } catch {
      // 忽略关闭错误
    }
  }
}

/**
 * The writable facade. A lease is acquired before opening SQLite so a second
 * process cannot become a concurrent writer for the same session file.
 */
export class SessionMessageWriter implements IMessageStore {
  private readonly store: SessionSqliteStore
  private readonly leasePath: string
  private closed = false

  constructor(sessionId: string, dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true })
    this.leasePath = `${dbPath}.writer-lease`
    let fd: number | undefined
    try {
      fd = openSync(this.leasePath, 'wx', 0o600)
      writeFileSync(fd, JSON.stringify({ pid: process.pid }))
      closeSync(fd)
      fd = undefined
    } catch (error) {
      if (fd !== undefined) closeSync(fd)
      throw new Error(`message writer lease is held: ${this.leasePath}`, { cause: error })
    }

    try {
      this.store = new SessionSqliteStore(sessionId, dbPath)
    } catch (error) {
      unlinkSync(this.leasePath)
      throw error
    }
  }

  append(raw: AppendEntry, normalized: NormalizedAppendEntry[]): AppendResult {
    this.assertOpen()
    return this.store.append(raw, normalized)
  }

  listNormalizedPage(params: ListNormalizedPageParams): ListNormalizedPageResult {
    return this.store.listNormalizedPage(params)
  }

  listNormalizedAfter(afterSeq: number): NormalizedSessionMessage[] {
    return this.store.listNormalizedAfter(afterSeq)
  }

  listAfter(afterSeq: number, throughSeq: number): SessionMessage[] {
    return this.store.listAfter(afterSeq, throughSeq)
  }

  maxSeq(): number {
    return this.store.maxSeq()
  }

  close(): void {
    if (this.closed) return
    this.store.close()
    unlinkSync(this.leasePath)
    this.closed = true
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('message writer is closed')
  }
}

/** Strict read-only facade. It never creates schema, directories, or WAL state. */
export class SessionMessageReader {
  private readonly db: Database.Database
  private readonly sessionId: string

  constructor(sessionId: string, dbPath: string) {
    this.sessionId = sessionId
    this.db = new Database(dbPath, { readonly: true, fileMustExist: true })
  }

  listNormalizedAfter(afterSeq: number): NormalizedSessionMessage[] {
    const rows = this.db
      .prepare(/* sql */ `
        SELECT seq, created_at, runtime_type, kind, content_type, ref_seq, content
        FROM messages WHERE kind = 'normalized' AND seq > ? ORDER BY seq ASC
      `)
      .all(afterSeq) as MessageRow[]
    return rows.map((row) => rowToSessionMessage(row, this.sessionId) as NormalizedSessionMessage)
  }

  listAfter(afterSeq: number, throughSeq: number): SessionMessage[] {
    const rows = this.db
      .prepare(/* sql */ `
        SELECT seq, created_at, runtime_type, kind, content_type, ref_seq, content
        FROM messages WHERE seq > ? AND seq <= ? ORDER BY seq ASC
      `)
      .all(afterSeq, throughSeq) as MessageRow[]
    return rows.map((row) => rowToSessionMessage(row, this.sessionId))
  }

  listNormalizedPage(params: ListNormalizedPageParams): ListNormalizedPageResult {
    const rows = this.db
      .prepare(/* sql */ `
        SELECT seq, created_at, runtime_type, kind, content_type, ref_seq, content
        FROM messages WHERE kind = 'normalized' AND seq < ? ORDER BY seq DESC LIMIT ?
      `)
      .all(params.beforeSeq, params.limit + 1) as MessageRow[]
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

  maxSeq(): number {
    return (
      this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages').get() as {
        max_seq: number
      }
    ).max_seq
  }

  close(): void {
    this.db.close()
  }
}

// ─── Store 工厂 ──────────────────────────────────────────────────────

/** sessionId → shared store 缓存（同 session 复用连接） */
const storeCache = new Map<string, SessionSqliteStore>()

/**
 * 获取或创建 per-session store。
 * 同 sessionId 返回同一实例（连接复用）。
 */
export function getOrCreateStore(sessionId: string, dbPath: string): SessionSqliteStore {
  const existing = storeCache.get(sessionId)
  if (existing) return existing

  const store = new SessionSqliteStore(sessionId, dbPath)
  storeCache.set(sessionId, store)
  return store
}

/** 关闭并移除 session 的 store */
export function closeStore(sessionId: string): void {
  const store = storeCache.get(sessionId)
  if (store) {
    store.close()
    storeCache.delete(sessionId)
  }
}

/** 关闭所有 store */
export function closeAllStores(): void {
  for (const [_id, store] of storeCache) {
    try {
      store.close()
    } catch {
      // best-effort
    }
  }
  storeCache.clear()
}
