/**
 * performance/store — Daemon 本地独立观测库。
 *
 * 独立 SQLite 文件（model-performances<envSuffix>.db），不进主业务库，不参与
 * drizzle migration；写入按批入队，flush 时在单事务内落库，观测失败只计数。
 */

import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { getBeecodeaiDir, getEnvSuffix } from '../env-config'
import { PERFORMANCE_INDEXES_DDL, PERFORMANCE_TABLE_DDL, PERFORMANCE_WAL_PRAGMAS } from './schema'
import type {
  PerformanceListQuery,
  PerformanceOutcome,
  PerformanceQuery,
  PerformanceRecord,
  ProxyMode,
} from './types'

export function resolvePerformanceDbPath(): string {
  return join(getBeecodeaiDir(), `model-performance${getEnvSuffix()}.db`)
}

/** 记录本次进程启动以来的丢弃计数（写失败/队列溢出）。 */
export interface PerformanceDroppedCounter {
  count(): number
  add(n: number): void
}

export function createDroppedCounter(): PerformanceDroppedCounter {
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

export interface PerformanceGroup {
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
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
}

export interface PerformanceTrendBucket {
  bucketStart: number
  requests: number
  failures: number
  firstModelEventP95: number | null
}

export interface PerformanceSummary {
  since: number
  until: number
  timezone: string
  totals: {
    requests: number
    completed: number
    successRate: number | null
    cancelled: number
    dropped: number
    /**
     * 语义不可观测的响应数（未知 content-encoding，或观测解压失败）。观测 fail-open，不阻断请求：
     * 未知编码的 outcome 由传输事实决定；corrupt 压缩体记 streamError/decompress_failed，会计入失败。
     */
    observeFailures: number
    otherRequests: number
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
  byModel: PerformanceGroup[]
  byRuntime: PerformanceGroup[]
  byProxy: PerformanceGroup[]
  /** 窗口内非完成结果分布（outcome + errorClass），按次数降序；含 cancelled（客户端中断）。 */
  problemBreakdown: Array<{
    outcome: PerformanceOutcome
    errorClass: string | null
    count: number
  }>
  trend: PerformanceTrendBucket[]
}

interface PerformanceRow {
  id: number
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
  requestPath: string | null
  upstreamRequestId: string | null
  timezone: string
}

function rowToRecord(row: PerformanceRow): PerformanceRecord {
  return {
    ...row,
    endpointClass: row.endpointClass as PerformanceRecord['endpointClass'],
    outcome: row.outcome as PerformanceRecord['outcome'],
    responseCompression: row.responseCompression as PerformanceRecord['responseCompression'],
    proxyMode: row.proxyMode as ProxyMode,
    isStream: row.isStream === null ? null : row.isStream === 1,
  }
}

/** 只用于模型调用（endpointClass ∈ messages/chatCompletions/responses）的请求过滤。 */
const MODEL_ENDPOINT_SQL =
  "endpointClass IN ('anthropic.messages','openai.chat','openai.responses')"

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

/** 指定 IANA 时区在该时刻相对 UTC 的偏移（ms），用于把趋势桶对齐到本地小时/天。 */
function tzOffsetMs(timeZone: string, epochMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(epochMs))
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value)
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
    get('second'),
  )
  // asUtc 是「当地墙上时间当作 UTC」，与真实时刻（截到秒）之差即东区偏移。
  // 必须截到秒再相减，否则偏移会带上这一行的毫秒，导致同一时刻的每条记录都落进不同桶。
  return asUtc - Math.floor(epochMs / 1000) * 1000
}

/** 观测库完整性检查失败；归入 SQLITE_CORRUPT 分类，便于统一隔离重建。 */
export class PerformanceDbCorruptError extends Error {
  readonly code = 'SQLITE_CORRUPT'
  constructor(message: string) {
    super(message)
    this.name = 'PerformanceDbCorruptError'
  }
}

export class PerformanceStore {
  private readonly db: Database
  private readonly insertStmt: ReturnType<Database['prepare']> | null
  private pending: PerformanceRecord[] = []
  private flushScheduled = false
  private readonly dropped: PerformanceDroppedCounter
  private readonly now: () => number
  private readonly readOnly: boolean

  constructor(options: {
    dbPath: string
    dropped?: PerformanceDroppedCounter
    now?: () => number
    /** 只读打开已存在的观测库：不建目录、不建表、不准备写语句。 */
    readOnly?: boolean
  }) {
    this.readOnly = options.readOnly ?? false
    if (!this.readOnly) mkdirSync(dirname(options.dbPath), { recursive: true })
    this.dropped = options.dropped ?? createDroppedCounter()
    this.now = options.now ?? (() => Date.now())
    this.db = new Database(options.dbPath, { readonly: this.readOnly, strict: true })
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;')
      if (!this.readOnly) {
        this.db.exec(PERFORMANCE_WAL_PRAGMAS)
        this.db.exec(PERFORMANCE_TABLE_DDL)
        this.db.exec(PERFORMANCE_INDEXES_DDL)
      }
    } catch (error) {
      // 初始化失败时关闭已打开的句柄，避免残留句柄影响文件隔离（Windows 改名）。
      try {
        this.db.close()
      } catch {
        /* best-effort */
      }
      throw error
    }
    this.insertStmt = this.readOnly
      ? null
      : this.db.prepare(
          `INSERT INTO performance_records (
        startedAt, sessionId, taskId, agentId, runtimeType, providerId, modelApi,
        requestedModel, responseModel, endpointClass, isStream, upstreamHeadersMs, firstBodyByteMs,
        firstModelEventMs, generationMs, totalMs, streamGapMaxMs, outcome, httpStatus, errorClass,
        inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens,
        requestBytes, responseBytes, requestHeaderBytes, responseHeaderBytes, responseCompression,
        proxyMode, proxySource, requestPath, upstreamRequestId, timezone
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )`,
        )
  }

  /** 入队一条观测；实际写库异步批量完成，写失败只计入 dropped。 */
  enqueue(record: PerformanceRecord): void {
    if (this.readOnly) throw new Error('performance store is read-only')
    this.pending.push(record)
    if (!this.flushScheduled) {
      this.flushScheduled = true
      queueMicrotask(() => this.flush())
    }
  }

  /** 立即落库；查询前也应调用以保证读到最新写入。 */
  flush(): void {
    this.flushScheduled = false
    const insertStmt = this.insertStmt
    if (!insertStmt || this.pending.length === 0) return
    const batch = this.pending
    this.pending = []
    try {
      const tx = this.db.transaction((rows: PerformanceRecord[]) => {
        for (const row of rows) insertStmt.run(...this.toBindings(row))
      })
      tx(batch)
    } catch {
      this.dropped.add(batch.length)
    }
  }

  private toBindings(record: PerformanceRecord): SQLQueryBindings[] {
    return [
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
      record.requestPath,
      record.upstreamRequestId,
      record.timezone,
    ]
  }

  private windowWhere(
    query: PerformanceQuery,
    options: { modelOnly: boolean; problemOnly?: boolean },
  ): { sql: string; params: SQLQueryBindings[] } {
    const clauses = ['startedAt >= ?', 'startedAt < ?']
    if (options.modelOnly) clauses.push(MODEL_ENDPOINT_SQL)
    if (options.problemOnly) clauses.push("outcome <> 'completed'")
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
      // byModel 的 key 用 requestedModel ?? responseModel；过滤必须匹配同一有效模型，
      // 否则 requestedModel 为空的请求在详情页查不到（P6）。providerId 为空串表示 NULL。
      const model = rest.join('|')
      if (provider === '') {
        clauses.push('providerId IS NULL AND COALESCE(requestedModel, responseModel) = ?')
        params.push(model)
      } else {
        clauses.push('providerId = ? AND COALESCE(requestedModel, responseModel) = ?')
        params.push(Number(provider), model)
      }
    }
    return { sql: clauses.join(' AND '), params }
  }

  private selectWindow(query: PerformanceQuery): PerformanceRow[] {
    this.flush()
    const where = this.windowWhere(query, { modelOnly: true })
    return this.db
      .prepare(`SELECT * FROM performance_records WHERE ${where.sql} ORDER BY startedAt ASC`)
      .all(...where.params) as PerformanceRow[]
  }

  list(query: PerformanceListQuery): { items: PerformanceRecord[]; total: number } {
    this.flush()
    const where = this.windowWhere(query, {
      modelOnly: query.modelOnly ?? false,
      problemOnly: query.problemOnly ?? false,
    })
    const total = (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM performance_records WHERE ${where.sql}`)
        .get(...where.params) as { n: number }
    ).n
    const order =
      query.order === 'impact'
        ? "CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END ASC, totalMs DESC"
        : 'startedAt DESC'
    const rows = this.db
      .prepare(
        `SELECT * FROM performance_records WHERE ${where.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      )
      .all(...where.params, query.limit, query.offset ?? 0) as PerformanceRow[]
    return { items: rows.map(rowToRecord), total }
  }

  groupBy(
    rows: PerformanceRow[],
    keyOf: (row: PerformanceRow) => string,
    listOf: (row: PerformanceRow) => Partial<PerformanceGroup>,
  ): PerformanceGroup[] {
    type Accumulator = PerformanceGroup & {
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
          inputTokens: 0,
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
      group.inputTokens += row.inputTokens ?? 0
      group.cacheReadTokens += row.cacheReadTokens ?? 0
      group.outputTokens += row.outputTokens ?? 0
      if (row.outcome === 'completed' && row.firstModelEventMs !== null)
        group._firstEventValues.push(row.firstModelEventMs)
      if (row.outputTokens !== null && row.generationMs !== null && row.generationMs > 0) {
        group._outputTokens += row.outputTokens
        group._generationMs += row.generationMs
      }
    }
    const result: PerformanceGroup[] = []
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

  summary(query: PerformanceQuery, dropped: number, observeFailures: number): PerformanceSummary {
    const rows = this.selectWindow(query)
    const otherWindow = this.windowWhere(query, { modelOnly: false })
    const otherRequests = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM performance_records WHERE ${otherWindow.sql} AND endpointClass = 'other'`,
        )
        .get(...otherWindow.params) as { n: number }
    ).n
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

    const problemMap = new Map<
      string,
      { outcome: PerformanceOutcome; errorClass: string | null; count: number }
    >()
    for (const row of rows) {
      if (row.outcome === 'completed') continue
      const key = `${row.outcome}|${row.errorClass ?? ''}`
      const existing = problemMap.get(key)
      if (existing) existing.count += 1
      else
        problemMap.set(key, {
          outcome: row.outcome as PerformanceOutcome,
          errorClass: row.errorClass,
          count: 1,
        })
    }
    const problemBreakdown = [...problemMap.values()].sort((a, b) => b.count - a.count)

    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    const bucketMs = query.bucket === 'day' ? 86_400_000 : 3_600_000
    const trendMap = new Map<number, { requests: number; failures: number; values: number[] }>()
    for (const row of rows) {
      const offset = tzOffsetMs(tz, row.startedAt)
      // 先换算到当地时刻取整，再换回 UTC：边界落在当地 00:00。
      const bucketStart = Math.floor((row.startedAt + offset) / bucketMs) * bucketMs - offset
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
      timezone: tz,
      totals: {
        requests: rows.length,
        completed,
        successRate: successRate(completed, rows.length - cancelled),
        cancelled,
        dropped,
        observeFailures,
        otherRequests,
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
      problemBreakdown,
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

  /** 只按保留期清理；不随 Task 删除（数据生命周期与 Task 无关）。 */
  deleteOlderThan(cutoff: number): number {
    if (this.readOnly) throw new Error('performance store is read-only')
    this.flush()
    const result = this.db
      .prepare('DELETE FROM performance_records WHERE startedAt < ?')
      .run(cutoff)
    return Number(result.changes)
  }

  /** 轻量可用性探测：损坏 / 缺表在此抛错；供只读获取时 fail-fast。 */
  assertReadable(): void {
    this.db.prepare('SELECT 1 FROM performance_records LIMIT 1').get()
  }

  /**
   * 完整性探测（PRAGMA quick_check）：能发现 assertReadable 采样不到的深页损坏。
   * 只用于自愈判定，不用于每次读请求；损坏时抛 PerformanceDbCorruptError。
   */
  assertIntegrity(): void {
    const row = this.db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | null
    const value = row ? Object.values(row)[0] : 'ok'
    if (typeof value === 'string' && value !== 'ok') {
      throw new PerformanceDbCorruptError(`performance store integrity check failed: ${value}`)
    }
  }

  close(): void {
    try {
      this.flush()
    } catch {
      /* best-effort */
    }
    this.insertStmt?.finalize()
    this.db.close()
  }
}

/**
 * 只读打开已存在的观测库；文件不存在返回 null。
 *
 * 不创建文件/目录、不启动网关、不改写；打开后做一次轻量探测，
 * 损坏或缺表立即抛错，由调用方决定 fail-safe。
 */
export function openPerformanceStoreReadOnly(dbPath: string): PerformanceStore | null {
  if (!existsSync(dbPath)) return null
  const store = new PerformanceStore({ dbPath, readOnly: true })
  try {
    store.assertReadable()
  } catch (error) {
    store.close()
    throw error
  }
  return store
}

/**
 * 观测库是否处于「不可用、需隔离重建」的状态。
 *
 * 只认文件级损坏与缺表；锁等待、权限等瞬时/环境错误不触发改名。
 */
export function isPerformanceDbUnusable(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown } | null
  const code = candidate?.code
  if (code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT') return true
  const message = typeof candidate?.message === 'string' ? candidate.message : String(error)
  return (
    message.includes('file is not a database') ||
    message.includes('database disk image is malformed') ||
    message.includes('no such table: performance_records')
  )
}

/**
 * 把损坏的观测库及其 -wal/-shm 改名为 <db>.corrupt-<ts>（保留现场、不删除）。
 * 任一步失败只记日志，返回是否至少改成了一个文件。
 */
export function quarantinePerformanceDb(dbPath: string): boolean {
  const suffixes = ['', '-wal', '-shm']
  if (!suffixes.some((suffix) => existsSync(dbPath + suffix))) return false
  // 有界：只保留最近一份隔离现场，先移除同前缀旧文件。
  pruneQuarantineFiles(dbPath)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let moved = false
  for (const suffix of suffixes) {
    const source = dbPath + suffix
    if (!existsSync(source)) continue
    const target = `${dbPath}.corrupt-${stamp}${suffix}`
    try {
      renameSync(source, target)
      moved = true
    } catch (error) {
      console.error(`[performance] quarantine failed for ${source}: ${String(error)}`)
    }
  }
  return moved
}

/** 移除同前缀的旧隔离文件，保证隔离现场只保留最近一份。 */
function pruneQuarantineFiles(dbPath: string): void {
  const dir = dirname(dbPath)
  const prefix = `${basename(dbPath)}.corrupt-`
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue
    try {
      rmSync(join(dir, entry), { force: true })
    } catch (error) {
      console.error(`[performance] quarantine prune failed for ${entry}: ${String(error)}`)
    }
  }
}

/** 观测库尚未创建（无 Provider 开启）时的空汇总。 */
export function emptyPerformanceSummary(
  query: PerformanceQuery,
  dropped: number,
  observeFailures: number,
): PerformanceSummary {
  return {
    since: query.since,
    until: query.until,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    totals: {
      requests: 0,
      completed: 0,
      successRate: null,
      cancelled: 0,
      dropped,
      observeFailures,
      otherRequests: 0,
    },
    firstModelEvent: { p50: null, p95: null, p99: null, sampleCount: 0 },
    outputSpeed: { tokensPerSecond: null, sampleCount: 0 },
    traffic: {
      requestBytes: 0,
      responseBytes: 0,
      requestHeaderBytes: 0,
      responseHeaderBytes: 0,
      averageRequestBytes: null,
    },
    compression: {},
    byModel: [],
    byRuntime: [],
    byProxy: [],
    problemBreakdown: [],
    trend: [],
  }
}
