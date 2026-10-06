import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { RpcError } from './errors.js'

/**
 * 宿主自动备份状态目录的只读消费者（任务 #43869）。
 *
 * 数据源契约见 deploy/enterprise/backup/README.md §状态目录契约：
 *   <dir>/enabled.json                       启用标记（顶层，非记录）
 *   <dir>/<YYYY-MM>/<时间戳>-<RUN_ID>.json    每次运行一条记录
 *
 * 本模块只读目录；失败/未执行判定全部收在这里，Web/APP 只消费结果。
 */

/** 未执行阈值：24h 判定周期 + 2h 执行缓冲（备份每日 02:00、单次约 10 分钟，且只在运行结束时写状态）。 */
export const BACKUP_NOT_RUN_AFTER_MS = 26 * 60 * 60 * 1000
/** 历史分页大小。 */
export const BACKUP_HISTORY_PAGE_SIZE = 20

const MONTH_PATTERN = /^\d{4}-\d{2}$/
// 真实文件名带两个时间戳（时间戳-RUN_ID.json）；README 示例是单时间戳。
// 只要求以 UTC 时间戳开头、以 .json 结尾，不硬编码 RUN_ID 形状。
const RECORD_FILE_PATTERN = /^\d{8}T\d{6}Z.*\.json$/
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

const HUMAN_ERROR_TEXT: Record<string, string> = {
  unknown: '未知错误，请查看服务器宿主日志',
  locked: '已有备份任务在运行，本次跳过',
  dry_run: '预检完成（未写入仓库）',
  config: '备份配置错误',
  pg_unhealthy: '数据库容器未就绪',
  mount_error: '备份盘挂载失败',
  dump_failed: '数据库导出失败',
  attachments_failed: '附件备份失败',
  secret_scan_failed: '检测到密钥混入备份数据',
  restic_failed: '备份仓库写入失败',
  check_failed: '备份仓库校验失败',
  restore_failed: '数据恢复失败',
  audit_failed: '恢复数据与备份清单不一致',
  smoke_failed: '恢复后服务验证失败',
  // 保留用于历史状态记录展示：演练已不再产生该码，但旧记录里可能有，删除会让旧记录降级为“未知错误”。
  smoke_credentials_missing: '缺少演练凭据，无法完成恢复验证',
}

export type BackupTone = 'success' | 'failure' | 'skipped' | 'neutral'

export interface BackupRun {
  runId: string
  kind: string
  startedAt: string
  finishedAt: string
  durationMs: number
  result: string
  resultText: string
  tone: BackupTone
  errorCode: string
  errorText: string
  deployment: string
  dbDumpBytes: number
  attachmentsBytes: number
  repoTotalBytes: number
  snapshotId: string
  serverBuildId: string
  rtoMs?: number
}

export interface BackupAlert {
  active: boolean
  reason: 'failure' | 'not_run' | null
  text: string | null
  happenedAt: string | null
  everSucceeded: boolean
}

export interface BackupStatus {
  available: boolean
  configured: boolean
  enabledSince: string | null
  notRunAfterMs: number
  latestBackup: BackupRun | null
  latestSuccess: BackupRun | null
  latestDrill: BackupRun | null
  alert: BackupAlert
  history: BackupRun[]
  nextCursor: string | null
}

interface Entry {
  month: string
  file: string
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

export function humanizeErrorCode(errorCode: string): string {
  if (errorCode === '') return ''
  return HUMAN_ERROR_TEXT[errorCode] ?? '未知错误，请查看服务器宿主日志'
}

function resultText(result: string, errorCode: string): string {
  if (result === 'success') return errorCode === 'dry_run' ? '预检' : '成功'
  if (result === 'failure') return '失败'
  if (result === 'skipped') return '已跳过'
  return result
}

function resultTone(result: string, errorCode: string): BackupTone {
  if (result === 'success') return errorCode === 'dry_run' ? 'neutral' : 'success'
  if (result === 'failure') return 'failure'
  if (result === 'skipped') return 'skipped'
  return 'neutral'
}

/** 结构校验：kind/result 必须是非空字符串；其余字段缺失按默认值容错。坏记录返回 null。 */
function buildRun(json: Record<string, unknown>): BackupRun | null {
  const kind = json.kind
  const result = json.result
  if (typeof kind !== 'string' || kind.length === 0) return null
  if (typeof result !== 'string' || result.length === 0) return null
  const errorCode = toStringValue(json.errorCode)
  const run: BackupRun = {
    runId: toStringValue(json.runId),
    kind,
    startedAt: toStringValue(json.startedAt),
    finishedAt: toStringValue(json.finishedAt),
    durationMs: toNumberValue(json.durationMs),
    result,
    resultText: resultText(result, errorCode),
    tone: resultTone(result, errorCode),
    errorCode,
    errorText: humanizeErrorCode(errorCode),
    deployment: toStringValue(json.deployment),
    dbDumpBytes: toNumberValue(json.dbDumpBytes),
    attachmentsBytes: toNumberValue(json.attachmentsBytes),
    repoTotalBytes: toNumberValue(json.repoTotalBytes),
    snapshotId: toStringValue(json.snapshotId),
    serverBuildId: toStringValue(json.serverBuildId),
  }
  if (typeof json.rtoMs === 'number' && Number.isFinite(json.rtoMs)) run.rtoMs = json.rtoMs
  return run
}

function compareEntries(left: Entry, right: Entry): number {
  if (left.month !== right.month) return left.month < right.month ? -1 : 1
  if (left.file !== right.file) return left.file < right.file ? -1 : 1
  return 0
}

/** 月目录白名单 + 月内记录文件白名单，新→旧。目录缺失/不可读返回空。 */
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
      files = readdirSync(join(dir, month)).filter((name) => RECORD_FILE_PATTERN.test(name))
    } catch {
      continue
    }
    files.sort((left, right) => right.localeCompare(left))
    for (const file of files) entries.push({ month, file })
  }
  return entries
}

/** 游标是位置键：只做形状校验与位置比较，绝不拼进文件路径。 */
function parseCursor(cursor: string): Entry {
  const index = cursor.indexOf('/')
  if (index <= 0 || index === cursor.length - 1) throw new RpcError('InvalidParams', '游标无效')
  const month = cursor.slice(0, index)
  const file = cursor.slice(index + 1)
  if (!MONTH_PATTERN.test(month) || !RECORD_FILE_PATTERN.test(file)) {
    throw new RpcError('InvalidParams', '游标无效')
  }
  if (file.includes('/') || file.includes('..')) throw new RpcError('InvalidParams', '游标无效')
  return { month, file }
}

function emptyStatus(): BackupStatus {
  return {
    available: false,
    configured: false,
    enabledSince: null,
    notRunAfterMs: BACKUP_NOT_RUN_AFTER_MS,
    latestBackup: null,
    latestSuccess: null,
    latestDrill: null,
    alert: { active: false, reason: null, text: null, happenedAt: null, everSucceeded: false },
    history: [],
    nextCursor: null,
  }
}

/**
 * 读取状态目录并给出失败/未执行判定。
 * - 目录未挂载或不可读 → available=false。
 * - enabled.json 缺失/坏 JSON/结构不符 → configured=false。
 * - 记录文件坏 JSON/结构不符 → 跳过该文件（不抛 500）。
 */
export function readBackupStatus(
  dir: string | null,
  params: { cursor?: string | undefined } = {},
  now: number = Date.now(),
): BackupStatus {
  if (dir === null) return emptyStatus()
  try {
    if (!statSync(dir).isDirectory()) return emptyStatus()
    // 目录存在但当前进程不可读（EACCES）同样按「不可用」处理，不误报「自动备份未开启」。
    accessSync(dir, constants.R_OK)
  } catch {
    return emptyStatus()
  }

  const cursor = params.cursor === undefined ? null : parseCursor(params.cursor)

  let configured = false
  let enabledSince: string | null = null
  try {
    const json: unknown = JSON.parse(readFileSync(join(dir, 'enabled.json'), 'utf8'))
    if (json !== null && typeof json === 'object' && !Array.isArray(json)) {
      const record = json as Record<string, unknown>
      if (record.enabled === true) {
        configured = true
        enabledSince =
          typeof record.since === 'string' && parseIso(record.since) !== null ? record.since : null
      }
    }
  } catch {
    // 坏 JSON / 读不到：视为未配置
  }

  const entries = listEntries(dir)

  // 解析全部记录（最新的在前）。一天一条、长期保留，几百个小文件可接受。
  const runs: Array<{ entry: Entry; run: BackupRun; index: number }> = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as Entry
    let run: BackupRun | null = null
    try {
      const json: unknown = JSON.parse(readFileSync(join(dir, entry.month, entry.file), 'utf8'))
      if (json !== null && typeof json === 'object' && !Array.isArray(json)) {
        run = buildRun(json as Record<string, unknown>)
      }
    } catch {
      run = null
    }
    if (run !== null) runs.push({ entry, run, index })
  }

  // latest* 永远是全局最新的记录，与请求的是第几页无关。
  let latestBackup: BackupRun | null = null
  let latestSuccess: BackupRun | null = null
  let latestDrill: BackupRun | null = null
  for (const { run } of runs) {
    const isBackup = run.kind === 'backup'
    const isExecutedBackup =
      isBackup &&
      (run.result === 'success' || run.result === 'failure') &&
      run.errorCode !== 'dry_run'
    if (latestBackup === null && isExecutedBackup) latestBackup = run
    if (
      latestSuccess === null &&
      isBackup &&
      run.result === 'success' &&
      run.errorCode !== 'dry_run' &&
      parseIso(run.finishedAt) !== null
    ) {
      latestSuccess = run
    }
    if (latestDrill === null && run.kind === 'drill') latestDrill = run
    if (latestBackup !== null && latestSuccess !== null && latestDrill !== null) break
  }

  // 游标之后（更旧）的连续区间；entries 与 runs 都按新→旧。
  let start = 0
  if (cursor !== null) {
    const found = entries.findIndex((entry) => compareEntries(entry, cursor) < 0)
    start = found === -1 ? entries.length : found
  }
  const pageRuns = runs.filter((item) => item.index >= start)
  const history = pageRuns.slice(0, BACKUP_HISTORY_PAGE_SIZE).map((item) => item.run)
  const hasMore = pageRuns.length > BACKUP_HISTORY_PAGE_SIZE
  const lastPage = pageRuns[BACKUP_HISTORY_PAGE_SIZE - 1]
  const nextCursor = hasMore && lastPage ? `${lastPage.entry.month}/${lastPage.entry.file}` : null

  const alert: BackupAlert = {
    active: false,
    reason: null,
    text: null,
    happenedAt: null,
    everSucceeded: false,
  }
  if (configured) {
    const successAt = latestSuccess !== null ? parseIso(latestSuccess.finishedAt) : null
    alert.everSucceeded = successAt !== null
    const since = parseIso(enabledSince)
    if (latestBackup !== null && latestBackup.result === 'failure') {
      alert.active = true
      alert.reason = 'failure'
      alert.text = `备份失败：${latestBackup.errorText || '未知原因'}`
      alert.happenedAt = latestBackup.finishedAt || null
    } else {
      let stale: boolean
      if (successAt !== null) stale = now - successAt >= BACKUP_NOT_RUN_AFTER_MS
      else if (since !== null) stale = now - since >= BACKUP_NOT_RUN_AFTER_MS
      else stale = true
      if (stale) {
        alert.active = true
        alert.reason = 'not_run'
        alert.text =
          successAt !== null
            ? '超过 24 小时没有成功备份'
            : since !== null
              ? '已开启超过 24 小时，仍没有成功备份'
              : '自动备份已开启，但还没有成功备份记录'
        alert.happenedAt = latestSuccess?.finishedAt ?? enabledSince
      }
    }
  }

  return {
    available: true,
    configured,
    enabledSince,
    notRunAfterMs: BACKUP_NOT_RUN_AFTER_MS,
    latestBackup,
    latestSuccess,
    latestDrill,
    alert,
    history,
    nextCursor,
  }
}
