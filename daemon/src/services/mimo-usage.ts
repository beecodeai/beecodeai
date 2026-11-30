/**
 * MiMo Code 用量取数：直接读引擎自己的 SQLite（`mimocode.db` 的 `message` 表）。
 *
 * 计数契约（任务 45316 提案）：
 * - 只消费 assistant 消息的 `data.tokens`（input 已不含缓存，和 ccusage 口径一致）；
 * - totalTokens = input + output + cacheRead + cacheWrite；
 * - 路径跟随引擎自己的解析顺序：MIMOCODE_DB → data 目录 mimocode.db → channel 库
 *   `mimocode-<channel>.db`；data 目录 = MIMOCODE_HOME/data → XDG_DATA_HOME/mimocode
 *   → ~/.local/share/mimocode；
 * - 数据库不存在（ENOENT，含 MIMOCODE_DB 指到不存在的文件）/ `:memory:` 返回空集；
 *   data 目录不可读、数据库打不开、SQL 失败抛错（上层记为来源 error）；
 * - 0 token 的 assistant 消息（如 `<synthetic>` 占位）不进模型列表；assistant 消息缺少
 *   `tokens` 视为字段缺失，跳过并记告警。
 */

import { Database } from 'bun:sqlite'
import { readdirSync, type Stats, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import { getLoginEnvironment } from './login-shell'
import { formatDateInTimezone, startOfDayEpochMs } from './usage-date'
import type {
  NativeUsageCollector,
  UsageDailyRow,
  UsageModelRow,
  UsageSessionUsage,
  UsageSourceCollection,
} from './usage-report-types'
import {
  addUsageTokenCounter,
  emptyUsageTokenCounter,
  type UsageTokenCounter,
  usageTokenUsage,
} from './usage-token'

const MAX_WARNINGS = 20
const CHANNEL_DB_PATTERN = /^mimocode-.+\.db$/

export interface MimoUsageOptions {
  /** 数据库路径；默认按登录环境解析。测试注入用。 */
  databasePath?: string
  /** 读取登录环境的实现；默认和运行时一致（login shell 快照）。测试注入用。 */
  getEnvironment?: (cwd: string) => Promise<Readonly<Record<string, string>>>
}

interface ScanStats {
  parseErrors: number
  missingTimestamp: number
  missingTokens: number
  multipleChannelDatabases: number
}

interface UsageRecord {
  sessionId: string
  timestamp: number
  model: string
  counter: UsageTokenCounter
}

interface DayBucket {
  counter: UsageTokenCounter
  models: Map<string, UsageTokenCounter>
}

interface MessageRow {
  session_id: string
  data: string
}

/** 按引擎自己的规则解析 data 目录：MIMOCODE_HOME/data → XDG_DATA_HOME/mimocode → ~/.local/share/mimocode。 */
export function resolveMimoDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const mimoHome = env.MIMOCODE_HOME?.trim()
  if (mimoHome && mimoHome.length > 0) {
    if (!isAbsolute(mimoHome)) {
      throw new Error(`MIMOCODE_HOME 必须是绝对路径，当前是: ${mimoHome}`)
    }
    return join(mimoHome, 'data')
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim()
  if (xdgDataHome && xdgDataHome.length > 0) return join(xdgDataHome, 'mimocode')
  return join(home, '.local', 'share', 'mimocode')
}

/** 解析数据库文件；返回 null 表示没有数据（没安装 / `:memory:`）。 */
export function resolveMimoDatabasePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { path: string | null; warning?: string } {
  const override = env.MIMOCODE_DB?.trim()
  if (override && override.length > 0) {
    if (override === ':memory:') return { path: null }
    return { path: isAbsolute(override) ? override : join(resolveMimoDataDir(env), override) }
  }

  const dataDir = resolveMimoDataDir(env)
  const defaultPath = join(dataDir, 'mimocode.db')
  if (statOrNull(defaultPath) !== null) return { path: defaultPath }

  let names: string[]
  try {
    names = readdirSync(dataDir).filter((name) => CHANNEL_DB_PATTERN.test(name))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { path: null }
    throw error
  }
  if (names.length === 0) return { path: null }
  if (names.length === 1) return { path: join(dataDir, names[0]!) }

  const newest = names
    .map((name) => {
      try {
        return { name, mtimeMs: statSync(join(dataDir, name)).mtimeMs }
      } catch {
        return { name, mtimeMs: 0 }
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]!
  return {
    path: join(dataDir, newest.name),
    warning: `mimocode: data 目录有 ${names.length} 个 channel 数据库，已使用最近写入的 ${newest.name}`,
  }
}

export function createMimoUsageCollector(options: MimoUsageOptions = {}): NativeUsageCollector {
  const getEnvironment = options.getEnvironment ?? getLoginEnvironment

  return async (range): Promise<UsageSourceCollection> => {
    let resolved: { path: string | null; warning?: string }
    if (options.databasePath !== undefined) {
      resolved = { path: options.databasePath }
    } else {
      resolved = resolveMimoDatabasePath(await getEnvironment(getBeecodeaiDir()))
    }
    if (resolved.path === null || statOrNull(resolved.path) === null) return emptyCollection()

    const stats: ScanStats = {
      parseErrors: 0,
      missingTimestamp: 0,
      missingTokens: 0,
      multipleChannelDatabases: 0,
    }
    const warnings: string[] = []
    if (resolved.warning !== undefined) {
      stats.multipleChannelDatabases += 1
      warnings.push(resolved.warning)
    }

    const sinceEpochMs = startOfDayEpochMs(range.since, range.timezone)
    const rows = readMessages(resolved.path, sinceEpochMs)
    const days = new Map<string, DayBucket>()
    const sessions = new Map<string, UsageTokenCounter>()

    for (const row of rows) {
      const record = parseMessage(row, stats)
      if (record === null) continue
      const date = formatDateInTimezone(new Date(record.timestamp), range.timezone)
      if (date < range.since || date > range.until) continue
      addRecord(days, sessions, date, record)
    }

    return buildCollection(days, sessions, stats, warnings)
  }
}

function emptyCollection(): UsageSourceCollection {
  return {
    report: {
      source: 'mimocode',
      status: 'ok',
      totals: usageTokenUsage(emptyUsageTokenCounter()),
      daily: [],
      models: [],
    },
    sessions: [],
    warnings: [],
  }
}

function readMessages(path: string, sinceEpochMs: number): MessageRow[] {
  let database: Database
  try {
    database = new Database(path, { readonly: true })
  } catch (error) {
    throw new Error(`mimocode 数据库打不开: ${path}`, { cause: error })
  }
  try {
    return database
      .query('SELECT session_id, data FROM message WHERE time_created >= ?')
      .all(sinceEpochMs) as MessageRow[]
  } catch (error) {
    throw new Error(`mimocode 读取 message 表失败: ${path}`, { cause: error })
  } finally {
    database.close()
  }
}

function parseMessage(row: MessageRow, stats: ScanStats): UsageRecord | null {
  let data: Record<string, unknown> | null
  try {
    data = asRecord(JSON.parse(row.data))
  } catch {
    stats.parseErrors += 1
    return null
  }
  if (data === null || data.role !== 'assistant') return null

  const tokens = asRecord(data.tokens)
  if (tokens === null) {
    stats.missingTokens += 1
    return null
  }
  const time = asRecord(data.time)
  const timestamp = time !== null && typeof time.created === 'number' ? time.created : null
  if (timestamp === null || !Number.isFinite(timestamp)) {
    stats.missingTimestamp += 1
    return null
  }

  const cache = asRecord(tokens.cache)
  const inputTokens = nonNegative(tokens.input)
  const outputTokens = nonNegative(tokens.output)
  const cacheReadTokens = nonNegative(cache?.read)
  const cacheCreationTokens = nonNegative(cache?.write)
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens
  // 0 token 的 assistant 消息（如 <synthetic> 占位）不是一次有输出的模型调用，不进模型列表。
  if (totalTokens === 0) return null
  return {
    sessionId: row.session_id,
    timestamp,
    model: typeof data.modelID === 'string' && data.modelID.length > 0 ? data.modelID : 'unknown',
    counter: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      totalTokens,
      calls: 1,
    },
  }
}

function addRecord(
  days: Map<string, DayBucket>,
  sessions: Map<string, UsageTokenCounter>,
  date: string,
  record: UsageRecord,
): void {
  let day = days.get(date)
  if (day === undefined) {
    day = { counter: emptyUsageTokenCounter(), models: new Map() }
    days.set(date, day)
  }
  addUsageTokenCounter(day.counter, record.counter)
  let modelCounter = day.models.get(record.model)
  if (modelCounter === undefined) {
    modelCounter = emptyUsageTokenCounter()
    day.models.set(record.model, modelCounter)
  }
  addUsageTokenCounter(modelCounter, record.counter)

  let sessionCounter = sessions.get(record.sessionId)
  if (sessionCounter === undefined) {
    sessionCounter = emptyUsageTokenCounter()
    sessions.set(record.sessionId, sessionCounter)
  }
  addUsageTokenCounter(sessionCounter, record.counter)
}

function buildCollection(
  days: Map<string, DayBucket>,
  sessions: Map<string, UsageTokenCounter>,
  stats: ScanStats,
  warnings: string[],
): UsageSourceCollection {
  const totalCounter = emptyUsageTokenCounter()
  const allModels = new Map<string, UsageTokenCounter>()
  const daily: UsageDailyRow[] = []
  for (const [date, day] of [...days.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    addUsageTokenCounter(totalCounter, day.counter)
    for (const [model, counter] of day.models) {
      let aggregate = allModels.get(model)
      if (aggregate === undefined) {
        aggregate = emptyUsageTokenCounter()
        allModels.set(model, aggregate)
      }
      addUsageTokenCounter(aggregate, counter)
    }
    daily.push({ date, ...usageTokenUsage(day.counter) })
  }

  const models: UsageModelRow[] = [...allModels.entries()]
    .map(([model, counter]) => ({ model, ...usageTokenUsage(counter) }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))

  const sessionRows: UsageSessionUsage[] = [...sessions.entries()]
    .filter(([, counter]) => counter.calls > 0)
    .map(([sessionId, counter]) => ({
      source: 'mimocode',
      sessionId,
      ...usageTokenUsage(counter),
    }))

  if (stats.parseErrors > 0) {
    warnings.push(`mimocode: ${stats.parseErrors} 条 message 无法解析，已跳过`)
  }
  if (stats.missingTimestamp > 0) {
    warnings.push(`mimocode: ${stats.missingTimestamp} 条用量记录缺少时间，已跳过`)
  }
  if (stats.missingTokens > 0) {
    warnings.push(`mimocode: ${stats.missingTokens} 条 assistant 消息缺少 tokens，已跳过`)
  }

  return {
    report: {
      source: 'mimocode',
      status: 'ok',
      totals: usageTokenUsage(totalCounter),
      daily,
      models,
    },
    sessions: sessionRows,
    warnings:
      warnings.length <= MAX_WARNINGS
        ? warnings
        : [
            ...warnings.slice(0, MAX_WARNINGS),
            `mimocode: …还有 ${warnings.length - MAX_WARNINGS} 条告警`,
          ],
  }
}

/** stat 路径：ENOENT/ENOTDIR 视为不存在（返回 null），其它 IO 错误（如 EACCES）向上抛。 */
function statOrNull(path: string): Stats | null {
  try {
    return statSync(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}
