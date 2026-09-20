/**
 * observation/store — Daemon 本地独立观测库。
 *
 * 独立 SQLite 文件（model-observations<envSuffix>.db），不进主业务库，不参与
 * drizzle migration；写入按批入队，flush 时在单事务内落库，观测失败只计数。
 */

import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getBeecodeaiDir, getEnvSuffix } from '../env-config'
import {
  OBSERVATIONS_INDEXES_DDL,
  OBSERVATIONS_TABLE_DDL,
  OBSERVATIONS_WAL_PRAGMAS,
} from './schema'
import type { ObservationListQuery, ObservationQuery, ObservationRecord, ProxyMode } from './types'

export function resolveObservationDbPath(): string {
  return join(getBeecodeaiDir(), `model-observations${getEnvSuffix()}.db`)
}

/** 记录本次进程启动以来的丢弃计数（写失败/队列溢出）。 */
export interface ObservationDroppedCounter {
  count(): number
  add(n: number): void
}

export function createDroppedCounter(): ObservationDroppedCounter {
  let dropped = 0
  return {
    count: () => dropped,
    add: (n) => {
      dropped += n
    },
  }
}

export interface Quantiles {
  p50: number | null
  p95: number | null
  p99: number | null
  sampleCount: number
}

export interface ObservationGroup {
  key: string
  providerId: number | null
  requestedModel: string | null
  runtimeType: string | null
  proxyMode: ProxyMode | null
  requests: number
  completed: number
  successRate: number | null
  firstModelEvent: Quantiles
  tokensPerSecond: number | null
  requestBytes: number
  responseBytes: number
  cacheReadTokens: number
  outputTokens: number
}

export interface ObservationTrendBucket {
  bucketStart: number
  requests: number
  failures: number
  firstModelEventP95: number | null
}

export interface ObservationSummary {
  since: number
  until: number
  timezone: string
  totals: {
    requests: number
    completed: number
    successRate: number | null
    cancelled: number
    dropped: number
  }
  firstModelEvent: Quantiles
  outputSpeed: { tokensPerSecond: number | null; sampleCount: number }
  traffic: {
    requestBytes: number
    responseBytes: number
    requestHeaderBytes: number
    responseHeaderBytes: number
    averageRequestBytes: number | null
  }
  compression: Record<string, number>
  byModel: ObservationGroup[]
  byRuntime: ObservationGroup[]
  byProxy: ObservationGroup[]
  trend: ObservationTrendBucket[]
}

interface ObservationRow {
  observationId: string
  startedAt: number
  sessionId: number
  taskId: number | null
  agentId: number | null
  runtimeType: string
  providerId: number | null
  modelApi: string | null
  requestedModel: string | null
  responseModel: string | null
  endpointClass: string
  isStream: number | null
  upstreamHeadersMs: number | null
  firstBodyByteMs: number | null
  firstModelEventMs: number | null
  generationMs: number | null
  totalMs: number | null
  streamGapMaxMs: number | null
  outcome: string
  httpStatus: number | null
  errorClass: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  reasoningTokens: number | null
  requestBytes: number
  responseBytes: number
  requestHeaderBytes: number
  responseHeaderBytes: number
  responseCompression: string
  proxyMode: string
  proxySource: string | null
  attemptIndex: number | null
  upstreamRequestId: string | null
  timezone: string
}

function rowToRecord(row: ObservationRow): ObservationRecord {
  return {
    ...row,
    endpointClass: row.endpointClass as ObservationRecord['endpointClass'],
    outcome: row.outcome as ObservationRecord['outcome'],
    responseCompression: row.responseCompression as ObservationRecord['responseCompression'],
    proxyMode: row.proxyMode as ProxyMode,
    isStream: row.isStream === null ? null : row.isStream === 1,
  }
}

/** 只用于模型调用（endpointClass ∈ messages/chatCompletions/responses）的请求过滤。 */
const MODEL_ENDPOINT_SQL = "endpointClass IN ('messages','chatCompletions','responses')"

function computeQuantiles(values: number[]): Quantiles {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (sorted.length === 0) return { p50: null, p95: null, p99: null, sampleCount: 0 }
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), sampleCount: sorted.length }
}

function successRate(completed: number, denominator: number): number | null {
  if (denominator <= 0) return null
  return completed / denominator
}

export class ObservationStore {
  private readonly db: Database
  private readonly insertStmt: ReturnType<Database['prepare']>
  private pending: ObservationRecord[] = []
  private flushScheduled = false
  private readonly dropped: ObservationDroppedCounter
  private readonly now: () => number

  constructor(options: {
    dbPath: string
    dropped?: ObservationDroppedCounter
    now?: () => number
  }) {
    mkdirSync(dirname(options.dbPath), { recursive: true })
    this.dropped = options.dropped ?? createDroppedCounter()
    this.now = options.now ?? (() => Date.now())
    this.db = new Database(options.dbPath, { strict: true })
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec(OBSERVATIONS_WAL_PRAGMAS)
    this.db.exec(OBSERVATIONS_TABLE_DDL)
    this.db.exec(OBSERVATIONS_INDEXES_DDL)
    this.insertStmt = this.db.prepare(
      `INSERT OR REPLACE INTO observations (
        observationId, startedAt, sessionId, taskId, agentId, runtimeType, providerId, modelApi,
        requestedModel, responseModel, endpointClass, isStream, upstreamHeadersMs, firstBodyByteMs,
        firstModelEventMs, generationMs, totalMs, streamGapMaxMs, outcome, httpStatus, errorClass,
        inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens,
        requestBytes, responseBytes, requestHeaderBytes, responseHeaderBytes, responseCompression,
        proxyMode, proxySource, attemptIndex, upstreamRequestId, timezone
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )`,
    )
  }

  /** 入队一条观测；实际写库异步批量完成，写失败只计入 dropped。 */
  enqueue(record: ObservationRecord): void {
    this.pending.push(record)
    if (!this.flushScheduled) {
      this.flushScheduled = true
      queueMicrotask(() => this.flush())
    }
  }

  /** 立即落库；查询前也应调用以保证读到最新写入。 */
  flush(): void {
    this.flushScheduled = false
    if (this.pending.length === 0) return
    const batch = this.pending
    this.pending = []
    try {
      const tx = this.db.transaction((rows: ObservationRecord[]) => {
        for (const row of rows) this.insertStmt.run(...this.toBindings(row))
      })
      tx(batch)
    } catch {
      this.dropped.add(batch.length)
    }
  }

  private toBindings(record: ObservationRecord): SQLQueryBindings[] {
    return [
      record.observationId,
      record.startedAt,
      record.sessionId,
      record.taskId,
      record.agentId,
      record.runtimeType,
      record.providerId,
      record.modelApi,
      record.requestedModel,
      record.responseModel,
      record.endpointClass,
      record.isStream === null ? null : record.isStream ? 1 : 0,
      record.upstreamHeadersMs,
      record.firstBodyByteMs,
      record.firstModelEventMs,
      record.generationMs,
      record.totalMs,
      record.streamGapMaxMs,
      record.outcome,
      record.httpStatus,
      record.errorClass,
      record.inputTokens,
      record.outputTokens,
      record.cacheReadTokens,
      record.cacheWriteTokens,
      record.reasoningTokens,
      record.requestBytes,
      record.responseBytes,
      record.requestHeaderBytes,
      record.responseHeaderBytes,
      record.responseCompression,
      record.proxyMode,
      record.proxySource,
      record.attemptIndex,
      record.upstreamRequestId,
      record.timezone,
    ]
  }

  private windowWhere(query: ObservationQuery): { sql: string; params: SQLQueryBindings[] } {
    const clauses = ['startedAt >= ?', 'startedAt < ?', MODEL_ENDPOINT_SQL]
    const params: SQLQueryBindings[] = [query.since, query.until]
    if (query.sessionId !== undefined) {
      clauses.push('sessionId = ?')
      params.push(query.sessionId)
    }
    if (query.taskId !== undefined) {
      clauses.push('taskId = ?')
      params.push(query.taskId)
    }
    if (query.providerId !== undefined) {
      clauses.push('providerId = ?')
      params.push(query.providerId)
    }
    if (query.runtimeType !== undefined) {
      clauses.push('runtimeType = ?')
      params.push(query.runtimeType)
    }
    if (query.proxyMode !== undefined) {
      clauses.push('proxyMode = ?')
      params.push(query.proxyMode)
    }
    if (query.modelKey !== undefined) {
      const [provider, ...rest] = query.modelKey.split('|')
      clauses.push('providerId = ? AND requestedModel = ?')
      params.push(Number(provider), rest.join('|'))
    }
    return { sql: clauses.join(' AND '), params }
  }

  private selectWindow(query: ObservationQuery): ObservationRow[] {
    this.flush()
    const where = this.windowWhere(query)
    return this.db
      .prepare(`SELECT * FROM observations WHERE ${where.sql} ORDER BY startedAt ASC`)
      .all(...where.params) as ObservationRow[]
  }

  list(query: ObservationListQuery): { items: ObservationRecord[]; total: number } {
    this.flush()
    const where = this.windowWhere(query)
    const total = (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM observations WHERE ${where.sql}`)
        .get(...where.params) as { n: number }
    ).n
    const order =
      query.order === 'impact'
        ? "CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END ASC, totalMs DESC"
        : 'startedAt DESC'
    const rows = this.db
      .prepare(`SELECT * FROM observations WHERE ${where.sql} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...where.params, query.limit, query.offset ?? 0) as ObservationRow[]
    return { items: rows.map(rowToRecord), total }
  }

  groupBy(
    rows: ObservationRow[],
    keyOf: (row: ObservationRow) => string,
    listOf: (row: ObservationRow) => Partial<ObservationGroup>,
  ): ObservationGroup[] {
    type Accumulator = ObservationGroup & {
      _firstEventValues: number[]
      _outputTokens: number
      _generationMs: number
      _cancelled: number
    }
    const buckets = new Map<string, Accumulator>()
    for (const row of rows) {
      const key = keyOf(row)
      let group = buckets.get(key)
      if (!group) {
        group = {
          key,
          providerId: null,
          requestedModel: null,
          runtimeType: null,
          proxyMode: null,
          requests: 0,
          completed: 0,
          successRate: null,
          firstModelEvent: { p50: null, p95: null, p99: null, sampleCount: 0 },
          tokensPerSecond: null,
          requestBytes: 0,
          responseBytes: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          _firstEventValues: [],
          _outputTokens: 0,
          _generationMs: 0,
          _cancelled: 0,
          ...listOf(row),
        }
        buckets.set(key, group)
      }
      group.requests += 1
      if (row.outcome === 'completed') group.completed += 1
      if (row.outcome === 'cancelled') group._cancelled += 1
      group.requestBytes += row.requestBytes + row.requestHeaderBytes
      group.responseBytes += row.responseBytes + row.responseHeaderBytes
      group.cacheReadTokens += row.cacheReadTokens ?? 0
      group.outputTokens += row.outputTokens ?? 0
      if (row.outcome === 'completed' && row.firstModelEventMs !== null)
        group._firstEventValues.push(row.firstModelEventMs)
      if (row.outputTokens !== null && row.generationMs !== null && row.generationMs > 0) {
        group._outputTokens += row.outputTokens
        group._generationMs += row.generationMs
      }
    }
    const result: ObservationGroup[] = []
    for (const group of buckets.values()) {
      const { _firstEventValues, _outputTokens, _generationMs, _cancelled, ...rest } = group
      result.push({
        ...rest,
        firstModelEvent: computeQuantiles(_firstEventValues),
        successRate: successRate(group.completed, group.requests - _cancelled),
        tokensPerSecond: _generationMs > 0 ? _outputTokens / (_generationMs / 1000) : null,
      })
    }
    return result
  }

  summary(query: ObservationQuery, dropped: number): ObservationSummary {
    const rows = this.selectWindow(query)
    const completed = rows.filter((row) => row.outcome === 'completed').length
    const cancelled = rows.filter((row) => row.outcome === 'cancelled').length
    const firstEventValues: number[] = []
    let outputTokens = 0
    let generationMs = 0
    const compression: Record<string, number> = {}
    let requestBytes = 0
    let responseBytes = 0
    let requestHeaderBytes = 0
    let responseHeaderBytes = 0
    for (const row of rows) {
      if (row.outcome === 'completed' && row.firstModelEventMs !== null)
        firstEventValues.push(row.firstModelEventMs)
      if (row.outputTokens !== null && row.generationMs !== null && row.generationMs > 0) {
        outputTokens += row.outputTokens
        generationMs += row.generationMs
      }
      compression[row.responseCompression] = (compression[row.responseCompression] ?? 0) + 1
      requestBytes += row.requestBytes
      responseBytes += row.responseBytes
      requestHeaderBytes += row.requestHeaderBytes
      responseHeaderBytes += row.responseHeaderBytes
    }

    const bucketMs = query.bucket === 'day' ? 86_400_000 : 3_600_000
    const trendMap = new Map<number, { requests: number; failures: number; values: number[] }>()
    for (const row of rows) {
      const bucketStart = Math.floor(row.startedAt / bucketMs) * bucketMs
      let bucket = trendMap.get(bucketStart)
      if (!bucket) {
        bucket = { requests: 0, failures: 0, values: [] }
        trendMap.set(bucketStart, bucket)
      }
      bucket.requests += 1
      if (row.outcome !== 'completed' && row.outcome !== 'cancelled') bucket.failures += 1
      if (row.outcome === 'completed' && row.firstModelEventMs !== null)
        bucket.values.push(row.firstModelEventMs)
    }

    return {
      since: query.since,
      until: query.until,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      totals: {
        requests: rows.length,
        completed,
        successRate: successRate(completed, rows.length - cancelled),
        cancelled,
        dropped,
      },
      firstModelEvent: computeQuantiles(firstEventValues),
      outputSpeed: {
        tokensPerSecond: generationMs > 0 ? outputTokens / (generationMs / 1000) : null,
        sampleCount:
          generationMs > 0
            ? rows.filter((r) => r.outputTokens !== null && r.generationMs !== null).length
            : 0,
      },
      traffic: {
        requestBytes,
        responseBytes,
        requestHeaderBytes,
        responseHeaderBytes,
        averageRequestBytes:
          rows.length > 0 ? (requestBytes + requestHeaderBytes) / rows.length : null,
      },
      compression,
      byModel: this.groupBy(
        rows,
        (row) => `${row.providerId ?? ''}|${row.requestedModel ?? row.responseModel ?? ''}`,
        (row) => ({
          providerId: row.providerId,
          requestedModel: row.requestedModel ?? row.responseModel,
        }),
      ),
      byRuntime: this.groupBy(
        rows,
        (row) => row.runtimeType,
        (row) => ({ runtimeType: row.runtimeType }),
      ),
      byProxy: this.groupBy(
        rows,
        (row) => row.proxyMode,
        (row) => ({ proxyMode: row.proxyMode as ProxyMode }),
      ),
      trend: [...trendMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([bucketStart, bucket]) => ({
          bucketStart,
          requests: bucket.requests,
          failures: bucket.failures,
          firstModelEventP95: computeQuantiles(bucket.values).p95,
        })),
    }
  }

  deleteByTask(taskId: number): number {
    this.flush()
    const result = this.db.prepare('DELETE FROM observations WHERE taskId = ?').run(taskId)
    return Number(result.changes)
  }

  deleteOlderThan(cutoff: number): number {
    this.flush()
    const result = this.db.prepare('DELETE FROM observations WHERE startedAt < ?').run(cutoff)
    return Number(result.changes)
  }

  close(): void {
    try {
      this.flush()
    } catch {
      /* best-effort */
    }
    this.insertStmt.finalize()
    this.db.close()
  }
}
