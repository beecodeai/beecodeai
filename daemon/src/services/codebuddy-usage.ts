/**
 * CodeBuddy（腾讯 CodeBuddy Code）用量取数：直接解析 `~/.codebuddy/projects` 下的会话 transcript。
 *
 * 计数契约（任务 45316 提案）：
 * - 每条记录只取一份 usage：providerData.usage → message.usage → providerData.rawUsage；
 * - function_call / message / model-usage 三类记录都是一次独立模型调用，全部计入；
 * - 按记录 id 去重（会话恢复会复制记录）；
 * - CodeBuddy 的 input 含缓存命中，折算 inputTokens = input - cacheRead；
 *   totalTokens 取原始值，且必须等于折算后 input + cacheRead + cacheCreation + output，
 *   不等说明记录异常，跳过并记告警；
 * - 没有安装 / 没有数据返回空集；projects 目录不可读（EACCES 等 IO 错误）、
 *   projects 路径不是目录抛错（上层记为来源 error）。只有 ENOENT/ENOTDIR 视为没有数据；
 * - 没有 usage 的记录（用户消息、system 记录、被中断/未完成的调用）不是一次模型调用，
 *   有意跳过，不算异常；totalTokens 为 0 的记录不进模型列表（对总量没有影响）。
 */

import { readdirSync, readFileSync, type Stats, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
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

const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_WARNINGS = 20

export interface CodeBuddyUsageOptions {
  /** transcript 根目录（`.../projects`）；默认按登录环境解析。 */
  projectsRoot?: string
  /** 读取登录环境的实现；默认和运行时一致（login shell 快照）。测试注入用。 */
  getEnvironment?: (cwd: string) => Promise<Readonly<Record<string, string>>>
  maxFileBytes?: number
}

interface ScanStats {
  unreadableFiles: number
  oversizeFiles: number
  parseErrors: number
  missingTimestamp: number
  identityBroken: number
  duplicates: number
}

interface UsageRecord {
  id: string | null
  timestamp: number
  sessionId: string
  model: string
  counter: UsageTokenCounter
}

interface TranscriptFile {
  path: string
  mtimeMs: number
  size: number
}

interface DayBucket {
  counter: UsageTokenCounter
  models: Map<string, UsageTokenCounter>
}

/** 按引擎自己的配置解析 transcript 根目录：CODEBUDDY_CONFIG_DIR 优先，否则 ~/.codebuddy。 */
export function resolveCodeBuddyProjectsRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configured = env.CODEBUDDY_CONFIG_DIR?.trim()
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const base = configured && configured.length > 0 ? configured : join(home, '.codebuddy')
  return join(base, 'projects')
}

export function createCodeBuddyUsageCollector(
  options: CodeBuddyUsageOptions = {},
): NativeUsageCollector {
  const getEnvironment = options.getEnvironment ?? getLoginEnvironment
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES

  return async (range): Promise<UsageSourceCollection> => {
    const root =
      options.projectsRoot ?? resolveCodeBuddyProjectsRoot(await getEnvironment(getBeecodeaiDir()))
    const rootStat = statOrNull(root)
    if (rootStat === null) return emptyCollection()
    if (!rootStat.isDirectory()) {
      throw new Error(`CodeBuddy projects 路径不是目录: ${root}`)
    }

    const stats: ScanStats = {
      unreadableFiles: 0,
      oversizeFiles: 0,
      parseErrors: 0,
      missingTimestamp: 0,
      identityBroken: 0,
      duplicates: 0,
    }
    const warnings: string[] = []
    const sinceEpochMs = startOfDayEpochMs(range.since, range.timezone)
    const files = listTranscriptFiles(root, stats).filter((file) => file.mtimeMs >= sinceEpochMs)

    const days = new Map<string, DayBucket>()
    const sessions = new Map<string, UsageTokenCounter>()
    const seenRecordIds = new Set<string>()

    for (const file of files) {
      const records = readTranscript(file, maxFileBytes, stats)
      if (records === null) continue
      const fileSessionId = basename(file.path, '.jsonl')
      for (const record of records) {
        if (record.id !== null) {
          if (seenRecordIds.has(record.id)) {
            stats.duplicates += 1
            continue
          }
          seenRecordIds.add(record.id)
        }
        const date = formatDateInTimezone(new Date(record.timestamp), range.timezone)
        if (date < range.since || date > range.until) continue
        const sessionId = record.sessionId.length > 0 ? record.sessionId : fileSessionId
        addRecord(days, sessions, date, record.model, sessionId, record.counter)
      }
    }

    return buildCollection(days, sessions, stats, warnings)
  }
}

function emptyCollection(): UsageSourceCollection {
  return {
    report: {
      source: 'codebuddy',
      status: 'ok',
      totals: usageTokenUsage(emptyUsageTokenCounter()),
      daily: [],
      models: [],
    },
    sessions: [],
    warnings: [],
  }
}

function addRecord(
  days: Map<string, DayBucket>,
  sessions: Map<string, UsageTokenCounter>,
  date: string,
  model: string,
  sessionId: string,
  counter: UsageTokenCounter,
): void {
  let day = days.get(date)
  if (day === undefined) {
    day = { counter: emptyUsageTokenCounter(), models: new Map() }
    days.set(date, day)
  }
  addUsageTokenCounter(day.counter, counter)
  let modelCounter = day.models.get(model)
  if (modelCounter === undefined) {
    modelCounter = emptyUsageTokenCounter()
    day.models.set(model, modelCounter)
  }
  addUsageTokenCounter(modelCounter, counter)

  let sessionCounter = sessions.get(sessionId)
  if (sessionCounter === undefined) {
    sessionCounter = emptyUsageTokenCounter()
    sessions.set(sessionId, sessionCounter)
  }
  addUsageTokenCounter(sessionCounter, counter)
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
      source: 'codebuddy',
      sessionId,
      ...usageTokenUsage(counter),
    }))

  return {
    report: {
      source: 'codebuddy',
      status: 'ok',
      totals: usageTokenUsage(totalCounter),
      daily,
      models,
    },
    sessions: sessionRows,
    warnings: buildWarnings(stats, warnings),
  }
}

function buildWarnings(stats: ScanStats, extra: string[]): string[] {
  const warnings = [...extra]
  if (stats.unreadableFiles > 0) {
    warnings.push(`codebuddy: 跳过 ${stats.unreadableFiles} 个无法读取的 transcript`)
  }
  if (stats.oversizeFiles > 0) {
    warnings.push(`codebuddy: 跳过 ${stats.oversizeFiles} 个超过 64 MiB 的 transcript`)
  }
  if (stats.parseErrors > 0) {
    warnings.push(`codebuddy: ${stats.parseErrors} 行 transcript 无法解析，已跳过`)
  }
  if (stats.missingTimestamp > 0) {
    warnings.push(`codebuddy: ${stats.missingTimestamp} 条用量记录缺少时间戳，已跳过`)
  }
  if (stats.identityBroken > 0) {
    warnings.push(
      `codebuddy: ${stats.identityBroken} 条用量记录的 totalTokens 与折算后 input+cacheRead+cacheCreation+output 不一致，已跳过`,
    )
  }
  if (stats.duplicates > 0) {
    warnings.push(`codebuddy: ${stats.duplicates} 条重复记录已按 id 去重`)
  }
  if (warnings.length <= MAX_WARNINGS) return warnings
  return [
    ...warnings.slice(0, MAX_WARNINGS),
    `codebuddy: …还有 ${warnings.length - MAX_WARNINGS} 条告警`,
  ]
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

function listTranscriptFiles(root: string, stats: ScanStats): TranscriptFile[] {
  const files: TranscriptFile[] = []
  const walk = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true })
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(path)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      try {
        const stat = statSync(path)
        files.push({ path, mtimeMs: stat.mtimeMs, size: stat.size })
      } catch {
        stats.unreadableFiles += 1
      }
    }
  }
  walk(root)
  return files
}

function readTranscript(
  file: TranscriptFile,
  maxFileBytes: number,
  stats: ScanStats,
): UsageRecord[] | null {
  if (file.size > maxFileBytes) {
    stats.oversizeFiles += 1
    return null
  }
  let text: string
  try {
    text = readFileSync(file.path, 'utf8')
  } catch {
    stats.unreadableFiles += 1
    return null
  }

  const records: UsageRecord[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      stats.parseErrors += 1
      continue
    }
    const record = asRecord(parsed)
    if (record === null) {
      stats.parseErrors += 1
      continue
    }
    const normalized = normalizeRecord(record, stats)
    if (normalized !== null) records.push(normalized)
  }
  return records
}

function normalizeRecord(record: Record<string, unknown>, stats: ScanStats): UsageRecord | null {
  const providerData = asRecord(record.providerData)
  const providerUsage = asRecord(providerData?.usage)
  const messageUsage = asRecord(asRecord(record.message)?.usage)
  const rawUsage = asRecord(providerData?.rawUsage)
  const parts =
    providerUsage !== null
      ? providerUsageParts(providerUsage)
      : messageUsage !== null
        ? messageUsageParts(messageUsage)
        : rawUsage !== null
          ? rawUsageParts(rawUsage)
          : null
  if (parts === null) return null

  const timestamp = typeof record.timestamp === 'number' ? record.timestamp : null
  if (timestamp === null || !Number.isFinite(timestamp)) {
    stats.missingTimestamp += 1
    return null
  }

  // 四个字段全 0 才是「0 token 记录」（不是模型调用）：跳过，不进模型列表，也不算异常；
  // total=0 但其它字段非 0 是坏记录，继续走下面的恒等式校验并告警。
  if (
    parts.grossInputTokens === 0 &&
    parts.outputTokens === 0 &&
    parts.cacheReadTokens === 0 &&
    parts.cacheCreationTokens === 0
  ) {
    return null
  }

  const counter = normalizeParts(parts)
  if (counter === null) {
    stats.identityBroken += 1
    return null
  }

  const model =
    stringField(providerData, 'model') ?? stringField(providerData, 'requestModelId') ?? 'unknown'
  const sessionId = stringField(record, 'sessionId') ?? ''
  const id = stringField(record, 'id')
  return { id, timestamp, sessionId, model, counter }
}

interface UsageParts {
  grossInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalTokens: number
}

function providerUsageParts(usage: Record<string, unknown>): UsageParts {
  return {
    grossInputTokens: nonNegative(usage.inputTokens),
    outputTokens: nonNegative(usage.outputTokens),
    cacheReadTokens: cachedTokens(usage),
    cacheCreationTokens: 0,
    totalTokens: nonNegative(usage.totalTokens),
  }
}

function messageUsageParts(usage: Record<string, unknown>): UsageParts {
  return {
    grossInputTokens: nonNegative(usage.input_tokens),
    outputTokens: nonNegative(usage.output_tokens),
    cacheReadTokens: nonNegative(usage.cache_read_input_tokens),
    cacheCreationTokens: nonNegative(usage.cache_creation_input_tokens),
    totalTokens: nonNegative(usage.total_tokens),
  }
}

function rawUsageParts(usage: Record<string, unknown>): UsageParts {
  const promptDetails = asRecord(usage.prompt_tokens_details)
  return {
    grossInputTokens: nonNegative(usage.prompt_tokens),
    outputTokens: nonNegative(usage.completion_tokens),
    cacheReadTokens:
      nonNegative(promptDetails?.cached_tokens) ||
      nonNegative(usage.prompt_cache_hit_tokens) ||
      nonNegative(usage.cached_tokens),
    cacheCreationTokens:
      nonNegative(usage.cache_creation_input_tokens) ||
      nonNegative(usage.prompt_cache_write_tokens),
    totalTokens: nonNegative(usage.total_tokens),
  }
}

function normalizeParts(parts: UsageParts): UsageTokenCounter | null {
  const inputTokens = Math.max(0, parts.grossInputTokens - parts.cacheReadTokens)
  const expected =
    inputTokens + parts.cacheReadTokens + parts.cacheCreationTokens + parts.outputTokens
  if (parts.totalTokens !== expected) return null
  return {
    inputTokens,
    outputTokens: parts.outputTokens,
    cacheReadTokens: parts.cacheReadTokens,
    cacheCreationTokens: parts.cacheCreationTokens,
    totalTokens: parts.totalTokens,
    calls: 1,
  }
}

function cachedTokens(usage: Record<string, unknown>): number {
  const details = usage.inputTokensDetails
  if (Array.isArray(details)) {
    let sum = 0
    for (const item of details) {
      const record = asRecord(item)
      if (record !== null) sum += nonNegative(record.cached_tokens)
    }
    return sum
  }
  return nonNegative(usage.cached_tokens)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  if (record === null) return null
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}
