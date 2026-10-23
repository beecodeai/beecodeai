import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { RpcError } from './errors.js'

/**
 * 宿主自动备份状态目录的只读消费者（任务 #43881）。
 *
 * 数据源契约见 deploy/enterprise/backup/README.md §状态目录契约：
 *   <dir>/enabled.json                         启用标记（顶层，非运行记录）
 *   <dir>/<YYYY-MM>/<启动时刻>-<6位随机>.jsonl  一次运行一个文件，事件行
 *
 * 每个文件是 run_started / run_phase / run_finished 事件行。一个文件折叠成一个
 * 运行：没有合法 run_started 的文件跳过；没有 run_finished 的即未完成。进行中
 * 与未完成的判定只看最新一次运行，避免更早的悬空文件长期污染页面。
 */

/** 未执行阈值：24h 判定周期 + 2h 执行缓冲。 */
export const BACKUP_NOT_RUN_AFTER_MS = 26 * 60 * 60 * 1000
/** 历史分页大小。 */
export const BACKUP_HISTORY_PAGE_SIZE = 20
/** 未完成阈值：引擎每 5 分钟写一次心跳，超过该时长没有新事件即判未完成。 */
export const BACKUP_RUNNING_TIMEOUT_MS = 15 * 60 * 1000
/** 恢复演练陈旧阈值：每周一次演练漏一次 + 1 天缓冲。 */
export const BACKUP_DRILL_STALE_AFTER_MS = 8 * 24 * 60 * 60 * 1000

const MONTH_PATTERN = /^\d{4}-\d{2}$/
const RUN_FILE_PATTERN = /^\d{8}T\d{6}Z-[0-9a-f]{6}\.jsonl$/
const RUN_TIMESTAMP_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const SCHEMA = 1

const KIND_LABEL: Record<string, string> = { backup: '备份', check: '校验', drill: '演练' }

export type BackupAlertReason = 'failure' | 'not_run' | 'interrupted' | 'drill_stale'

export interface BackupRun {
  runId: string
  kind: string
  startedAt: string
  finishedAt: string
  durationMs: number
  phase: string
  result: string
  resultText: string
  errorCode: string
  errorMessage: string
  deployment: string
  dbDumpBytes: number
  attachmentsBytes: number
  giteaBytes: number
  repoTotalBytes: number
  dataSnapshotId: string
  serverBuildId: string
  recoveryDurationMs?: number
}

export interface BackupAlert {
  active: boolean
  reason: BackupAlertReason | null
  text: string | null
  happenedAt: string | null
}

export interface BackupStatus {
  available: boolean
  configured: boolean
  enabledAt: string | null
  running: BackupRun | null
  interrupted: BackupRun | null
  latestBackup: BackupRun | null
  latestSuccess: BackupRun | null
  latestDrill: BackupRun | null
  latestSuccessDrill: BackupRun | null
  alert: BackupAlert
  history: BackupRun[]
  nextCursor: string | null
}

interface Entry {
  month: string
  file: string
  key: string
}

interface FoldedRun {
  entry: Entry
  run: BackupRun
  startedMs: number
  lastMs: number
  finished: boolean
}

/** 只读 env：未设置即视为「状态目录不可用」，不猜默认路径。 */
export function resolveBackupStatusDir(): string | null {
  const value = process.env.BEECODEAI_SERVER_BACKUP_STATUS_DIR?.trim()
  return value ? value : null
}

function parseIso(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_PATTERN.test(value)) return null
  const ts = Date.parse(value)
  return Number.isFinite(ts) ? ts : null
}

function toStringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function toNumberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function resultText(result: string): string {
  if (result === 'success') return '成功'
  if (result === 'failure') return '失败'
  if (result === 'skipped') return '已跳过'
  return result
}

function entryStartMs(entry: Entry): number {
  const match = RUN_TIMESTAMP_PATTERN.exec(entry.file)
  if (match === null) return 0
  const iso =
    match[1] +
    '-' +
    match[2] +
    '-' +
    match[3] +
    'T' +
    match[4] +
    ':' +
    match[5] +
    ':' +
    match[6] +
    'Z'
  const ts = Date.parse(iso)
  return Number.isFinite(ts) ? ts : 0
}

/** 折叠单个 JSONL 文件；坏行 / 未知 event / schema 不符的行直接跳过。 */
function foldEntry(entry: Entry, raw: string): FoldedRun | null {
  let runId = ''
  let kind = ''
  let deployment = ''
  let startedAt = ''
  let startedMs = 0
  let lastMs = 0
  let phase = ''
  let finished = false
  let finishedAt = ''
  let result = ''
  let errorCode = ''
  let errorMessage = ''
  let durationMs = 0
  let dbDumpBytes = 0
  let attachmentsBytes = 0
  let giteaBytes = 0
  let repoTotalBytes = 0
  let dataSnapshotId = ''
  let serverBuildId = ''
  let recoveryDurationMs: number | undefined
  let started = false

  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let json: unknown
    try {
      json = JSON.parse(line)
    } catch {
      continue
    }
    if (json === null || typeof json !== 'object' || Array.isArray(json)) continue
    const record = json as Record<string, unknown>
    if (record.schema !== SCHEMA) continue
    const occurredMs = parseIso(record.occurredAt)
    const event = record.event
    if (event === 'run_started') {
      if (started) continue
      started = true
      runId = toStringValue(record.runId)
      kind = toStringValue(record.kind)
      deployment = toStringValue(record.deployment)
      startedAt = toStringValue(record.occurredAt)
      startedMs = occurredMs ?? entryStartMs(entry)
      lastMs = startedMs
    } else if (event === 'run_phase') {
      if (!started) continue
      const value = toStringValue(record.phase)
      if (value !== '') phase = value
      if (occurredMs !== null) lastMs = Math.max(lastMs, occurredMs)
    } else if (event === 'run_finished') {
      if (!started || finished) continue
      finished = true
      finishedAt = toStringValue(record.occurredAt)
      result = toStringValue(record.result)
      errorCode = toStringValue(record.errorCode)
      errorMessage = toStringValue(record.errorMessage)
      durationMs = toNumberValue(record.durationMs)
      dbDumpBytes = toNumberValue(record.dbDumpBytes)
      attachmentsBytes = toNumberValue(record.attachmentsBytes)
      giteaBytes = toNumberValue(record.giteaBytes)
      repoTotalBytes = toNumberValue(record.repoTotalBytes)
      dataSnapshotId = toStringValue(record.dataSnapshotId)
      serverBuildId = toStringValue(record.serverBuildId)
      if (
        typeof record.recoveryDurationMs === 'number' &&
        Number.isFinite(record.recoveryDurationMs)
      ) {
        recoveryDurationMs = record.recoveryDurationMs
      }
      if (occurredMs !== null) lastMs = Math.max(lastMs, occurredMs)
    }
  }

  if (!started) return null
  const run: BackupRun = {
    runId,
    kind,
    startedAt,
    finishedAt,
    durationMs,
    phase,
    result,
    resultText: finished ? resultText(result) : '',
    errorCode,
    errorMessage,
    deployment,
    dbDumpBytes,
    attachmentsBytes,
    giteaBytes,
    repoTotalBytes,
    dataSnapshotId,
    serverBuildId,
  }
  if (recoveryDurationMs !== undefined) run.recoveryDurationMs = recoveryDurationMs
  return { entry, run, startedMs, lastMs, finished }
}

/** 月目录白名单 + 月内运行文件白名单，新→旧。目录缺失/不可读返回空。 */
function listEntries(dir: string): Entry[] {
  let months: string[]
  try {
    months = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && MONTH_PATTERN.test(entry.name))
      .map((entry) => entry.name)
  } catch {
    return []
  }
  months.sort((left, right) => right.localeCompare(left))
  const entries: Entry[] = []
  for (const month of months) {
    let files: string[]
    try {
      files = readdirSync(join(dir, month)).filter((name) => RUN_FILE_PATTERN.test(name))
    } catch {
      continue
    }
    files.sort((left, right) => right.localeCompare(left))
    for (const file of files) entries.push({ month, file, key: month + '/' + file })
  }
  return entries
}

/** 游标是位置键：只做形状校验与位置比较，绝不拼进文件路径。 */
function parseCursor(cursor: string): Entry {
  const index = cursor.indexOf('/')
  if (index <= 0 || index === cursor.length - 1) throw new RpcError('InvalidParams', '游标无效')
  const month = cursor.slice(0, index)
  const file = cursor.slice(index + 1)
  if (!MONTH_PATTERN.test(month) || !RUN_FILE_PATTERN.test(file)) {
    throw new RpcError('InvalidParams', '游标无效')
  }
  if (file.includes('/') || file.includes('..')) throw new RpcError('InvalidParams', '游标无效')
  return { month, file, key: cursor }
}

function emptyStatus(): BackupStatus {
  return {
    available: false,
    configured: false,
    enabledAt: null,
    running: null,
    interrupted: null,
    latestBackup: null,
    latestSuccess: null,
    latestDrill: null,
    latestSuccessDrill: null,
    alert: { active: false, reason: null, text: null, happenedAt: null },
    history: [],
    nextCursor: null,
  }
}

/**
 * 读取状态目录并给出失败 / 进行中 / 未完成 / 未执行判定。
 * - 目录未挂载或不可读 → available=false。
 * - enabled.json 缺失 / 坏 JSON / 结构不符 → configured=false。
 * - 运行文件坏 JSON、坏行、schema 不符 → 跳过，不抛 500。
 */
export function readBackupStatus(
  dir: string | null,
  params: { cursor?: string | undefined } = {},
  now: number = Date.now(),
): BackupStatus {
  if (dir === null) return emptyStatus()
  try {
    if (!statSync(dir).isDirectory()) return emptyStatus()
    accessSync(dir, constants.R_OK)
  } catch {
    return emptyStatus()
  }

  const cursor = params.cursor === undefined ? null : parseCursor(params.cursor)

  let configured = false
  let enabledAt: string | null = null
  try {
    const json: unknown = JSON.parse(readFileSync(join(dir, 'enabled.json'), 'utf8'))
    if (json !== null && typeof json === 'object' && !Array.isArray(json)) {
      const record = json as Record<string, unknown>
      if (record.enabled === true) {
        configured = true
        enabledAt =
          typeof record.enabledAt === 'string' && parseIso(record.enabledAt) !== null
            ? record.enabledAt
            : null
      }
    }
  } catch {
    // 坏 JSON / 读不到：视为未配置
  }

  const entries = listEntries(dir)
  const parsed: FoldedRun[] = []
  for (const entry of entries) {
    let raw = ''
    try {
      raw = readFileSync(join(dir, entry.month, entry.file), 'utf8')
    } catch {
      continue
    }
    const folded = foldEntry(entry, raw)
    if (folded !== null) parsed.push(folded)
  }
  parsed.sort((left, right) => {
    if (left.startedMs !== right.startedMs) return right.startedMs - left.startedMs
    return right.run.runId.localeCompare(left.run.runId)
  })

  // 进行中 / 未完成只看最新一次运行；更早的悬空文件不再污染页面。
  const newest = parsed[0]
  let running: BackupRun | null = null
  let interrupted: BackupRun | null = null
  if (newest !== undefined && !newest.finished) {
    const base: BackupRun = { ...newest.run, finishedAt: '', result: '', resultText: '' }
    if (now - newest.lastMs <= BACKUP_RUNNING_TIMEOUT_MS) {
      running = { ...base, durationMs: Math.max(0, now - newest.startedMs), resultText: '进行中' }
    } else {
      interrupted = {
        ...base,
        durationMs: Math.max(0, newest.lastMs - newest.startedMs),
        resultText: '未完成',
      }
    }
  }

  const finishedRuns = parsed.filter((item) => item.finished)
  let latestBackup: BackupRun | null = null
  let latestSuccess: BackupRun | null = null
  let latestDrill: BackupRun | null = null
  let latestSuccessDrill: BackupRun | null = null
  for (const { run } of finishedRuns) {
    const isBackup = run.kind === 'backup'
    if (
      latestBackup === null &&
      isBackup &&
      (run.result === 'success' || run.result === 'failure')
    ) {
      latestBackup = run
    }
    if (
      latestSuccess === null &&
      isBackup &&
      run.result === 'success' &&
      parseIso(run.finishedAt) !== null
    ) {
      latestSuccess = run
    }
    if (latestDrill === null && run.kind === 'drill') latestDrill = run
    if (
      latestSuccessDrill === null &&
      run.kind === 'drill' &&
      run.result === 'success' &&
      parseIso(run.finishedAt) !== null
    ) {
      latestSuccessDrill = run
    }
    if (
      latestBackup !== null &&
      latestSuccess !== null &&
      latestDrill !== null &&
      latestSuccessDrill !== null
    ) {
      break
    }
  }

  // 位置键分页：cursor 指向上次返回的最后一条，之后（更旧）继续取。
  let start = 0
  if (cursor !== null) {
    const found = parsed.findIndex((item) => item.entry.key === cursor.key)
    if (found >= 0) {
      start = found + 1
    } else {
      const cursorMs = entryStartMs(cursor)
      const older = parsed.findIndex((item) => item.startedMs < cursorMs)
      start = older === -1 ? parsed.length : older
    }
  }
  const remaining = parsed.slice(start).filter((item) => item.finished)
  const history = remaining.slice(0, BACKUP_HISTORY_PAGE_SIZE).map((item) => item.run)
  const hasMore = remaining.length > BACKUP_HISTORY_PAGE_SIZE
  const lastPage = remaining[BACKUP_HISTORY_PAGE_SIZE - 1]
  const nextCursor = hasMore && lastPage !== undefined ? lastPage.entry.key : null

  const alert: BackupAlert = { active: false, reason: null, text: null, happenedAt: null }
  if (configured) {
    if (interrupted !== null) {
      alert.active = true
      alert.reason = 'interrupted'
      alert.text = '上次' + (KIND_LABEL[interrupted.kind] ?? '备份') + '未完成'
      alert.happenedAt = interrupted.startedAt || null
    } else if (latestBackup !== null && latestBackup.result === 'failure') {
      alert.active = true
      alert.reason = 'failure'
      alert.text =
        '备份失败：' + (latestBackup.errorMessage || latestBackup.errorCode || '未知原因')
      alert.happenedAt = latestBackup.finishedAt || null
    } else {
      const successAt = latestSuccess !== null ? parseIso(latestSuccess.finishedAt) : null
      const since = parseIso(enabledAt)
      let notRun: boolean
      if (successAt !== null) notRun = now - successAt >= BACKUP_NOT_RUN_AFTER_MS
      else if (since !== null) notRun = now - since >= BACKUP_NOT_RUN_AFTER_MS
      else notRun = true
      if (notRun) {
        alert.active = true
        alert.reason = 'not_run'
        alert.text =
          successAt !== null
            ? '超过 24 小时没有成功备份'
            : since !== null
              ? '已开启超过 24 小时，仍没有成功备份'
              : '自动备份已开启，但还没有成功备份记录'
        alert.happenedAt = latestSuccess?.finishedAt ?? enabledAt
      } else {
        // 备份本身正常，才轮到恢复演练陈旧；从未成功演练时从 enabledAt 起算宽限。
        const drillAt = latestSuccessDrill !== null ? parseIso(latestSuccessDrill.finishedAt) : null
        let drillStale: boolean
        if (drillAt !== null) drillStale = now - drillAt >= BACKUP_DRILL_STALE_AFTER_MS
        else if (since !== null) drillStale = now - since >= BACKUP_DRILL_STALE_AFTER_MS
        else drillStale = true
        if (drillStale) {
          alert.active = true
          alert.reason = 'drill_stale'
          alert.text =
            drillAt !== null
              ? '超过 8 天没有成功恢复演练'
              : since !== null
                ? '已开启超过 8 天，仍没有成功恢复演练'
                : '自动备份已开启，但还没有成功恢复演练'
          alert.happenedAt = latestSuccessDrill?.finishedAt ?? enabledAt
        }
      }
    }
  }

  return {
    available: true,
    configured,
    enabledAt,
    running,
    interrupted,
    latestBackup,
    latestSuccess,
    latestDrill,
    latestSuccessDrill,
    alert,
    history,
    nextCursor,
  }
}
