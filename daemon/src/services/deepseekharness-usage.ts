/**
 * DeepSeek Harness 用量取数（方案 A）：直接解析 `$DSH_HOME/sessions` 下的原生会话日志。
 *
 * 口径（与 #43423 一致）：
 * - 只消费 provider 在 `assistant/message.data.usage` 回报的数值；
 * - `totalTokens` 直接取原生日志值，同时校验 `total == input + cacheRead + output`；
 * - `reasoningTokens` 是 `outputTokens` 的子集，单独展示、不叠加；
 * - DSH 没有 `cacheWriteTokens`，`cacheCreationTokens` 恒为 0。
 *
 * 兼容性（Best Effort）：坏文件、未知版本、缺 usage 一律跳过并计入告警，不报错；
 * 只有 `sessions` 根目录不存在才判 `unavailable`。
 */

import { spawn } from 'node:child_process'
import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { cpus, homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { getBeecodeaiDir } from '../env-config'
import { resolveSelfInvocation } from './self-invocation'
import { formatDateInTimezone, startOfDayEpochMs } from './usage-date'
import type {
  NativeUsageCollector,
  TokenUsage,
  UsageDailyRow,
  UsageModelRow,
  UsageRange,
  UsageSessionUsage,
  UsageSourceCollection,
  UsageSourceReport,
} from './usage-report-types'

export class DeepSeekHarnessUsageUnavailableError extends Error {
  constructor(message = 'DeepSeek Harness sessions directory is unavailable') {
    super(message)
    this.name = 'DeepSeekHarnessUsageUnavailableError'
  }
}

const MAX_SESSION_FILE_BYTES = 64 * 1024 * 1024
// 已知的最高会话格式版本；仅用于「更高版本」告警。v0–v4 都按 best-effort 解析。
const SUPPORTED_FORMAT_VERSION = 4
const SHARD_FILE_THRESHOLD = 64
const SHARD_BYTE_THRESHOLD = 32 * 1024 * 1024
const MAX_SHARDS = 8
const MAX_WARNINGS = 20
const SESSION_FILE_PATTERN = /^session(?:\.v(\d+))?\.jsonl\.zstd$/

interface TokenCounter {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  reasoningTokens: number
  totalTokens: number
  calls: number
}

interface SessionDayData extends TokenCounter {
  models: Record<string, TokenCounter>
}

export interface ScannedSession {
  sessionId: string
  daily: Record<string, SessionDayData>
}

export interface ScanStats {
  unreadable: number
  oversize: number
  missingHeader: number
  identityMismatch: number
  unknownVersion: number
  missingUsage: number
  identityBroken: number
  seededWithoutSeedLength: number
  parseErrors: number
}

export interface ScanOutcome {
  sessions: ScannedSession[]
  stats: ScanStats
}

export interface ScanRequest {
  paths: readonly string[]
  timezone: string
  maxFileBytes?: number
}

export type DeepSeekHarnessShardRunner = (request: ScanRequest) => Promise<ScanOutcome>

interface SessionFile {
  path: string
  mtimeMs: number
  size: number
}

export interface DeepSeekHarnessUsageOptions {
  /** 测试或自定义部署时覆盖会话根目录；默认取 `DSH_HOME`（或 `$HOME/.dsh`）下的 `sessions`。 */
  sessionsRoot?: string
  maxFileBytes?: number
  shardRunner?: DeepSeekHarnessShardRunner
  shardFileThreshold?: number
  shardByteThreshold?: number
  maxShards?: number
}

export function resolveDeepSeekHarnessSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const dshHome = env.DSH_HOME?.trim()
  const home = env.HOME?.trim()
  const base =
    dshHome && dshHome.length > 0
      ? dshHome
      : join(home && home.length > 0 ? home : homedir(), '.dsh')
  return join(base, 'sessions')
}

export function emptyScanStats(): ScanStats {
  return {
    unreadable: 0,
    oversize: 0,
    missingHeader: 0,
    identityMismatch: 0,
    unknownVersion: 0,
    missingUsage: 0,
    identityBroken: 0,
    seededWithoutSeedLength: 0,
    parseErrors: 0,
  }
}

/** 把 source 的计数并入 target；分片合并与 listing 阶段统计都用它。 */
export function mergeScanStats(target: ScanStats, source: ScanStats): ScanStats {
  for (const key of Object.keys(target) as (keyof ScanStats)[]) target[key] += source[key]
  return target
}

function emptyCounter(): TokenCounter {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    calls: 0,
  }
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 扫描一组会话文件；单个文件失败只累计 stats，不抛出。 */
export function scanDeepSeekHarnessFiles(request: ScanRequest): ScanOutcome {
  const stats = emptyScanStats()
  const sessions: ScannedSession[] = []
  const maxFileBytes = request.maxFileBytes ?? MAX_SESSION_FILE_BYTES
  for (const path of request.paths) {
    const session = scanSessionFile(path, request.timezone, maxFileBytes, stats)
    if (session !== null) sessions.push(session)
  }
  return { sessions, stats }
}

function scanSessionFile(
  path: string,
  timezone: string,
  maxFileBytes: number,
  stats: ScanStats,
): ScannedSession | null {
  let size: number
  try {
    size = statSync(path).size
  } catch {
    stats.unreadable += 1
    return null
  }
  if (size > maxFileBytes) {
    stats.oversize += 1
    return null
  }

  let text: string
  try {
    text = zstdDecompressSync(readFileSync(path)).toString('utf8')
  } catch {
    stats.unreadable += 1
    return null
  }

  const lines = text.split('\n')
  let headerLineIndex = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.trim().length > 0) {
      headerLineIndex = index
      break
    }
  }
  if (headerLineIndex === -1) {
    stats.missingHeader += 1
    return null
  }

  const header = parseJsonObject(lines[headerLineIndex]!)
  if (header === null || header.type !== 'session') {
    stats.missingHeader += 1
    return null
  }

  const directorySessionId = basename(dirname(path))
  const headerSessionId = typeof header.id === 'string' && header.id.length > 0 ? header.id : null
  if (headerSessionId !== null && headerSessionId !== directorySessionId) {
    stats.identityMismatch += 1
    return null
  }
  const sessionId = headerSessionId ?? directorySessionId

  const formatVersion = typeof header.version === 'number' ? header.version : 0
  if (formatVersion > SUPPORTED_FORMAT_VERSION) stats.unknownVersion += 1

  const seedLength = typeof header.seedLength === 'number' ? header.seedLength : undefined
  // v4 的继承边界是「最后一个 data.inherited === true 的 session/end-seed」；
  // v0–v3 沿用 header.seedLength 的旧语义（前缀里原样拷贝的无标记 marker 不作边界）。
  let inheritedMarkerSeq: number | undefined
  for (const line of lines) {
    if (!line.includes('"session/end-seed"')) continue
    const marker = parseJsonObject(line)
    if (
      marker?.type === 'session/end-seed' &&
      (marker.data as { inherited?: unknown } | undefined)?.inherited === true &&
      typeof marker.seq === 'number'
    ) {
      inheritedMarkerSeq = marker.seq
    }
  }
  const isForkChild = header.parentSession !== undefined && header.isSeeded === true
  if (isForkChild && inheritedMarkerSeq === undefined && seedLength === undefined) {
    stats.seededWithoutSeedLength += 1
  }
  const firstOwnSeq =
    seedLength !== undefined
      ? header.parentSession !== undefined
        ? seedLength
        : 0
      : inheritedMarkerSeq !== undefined
        ? inheritedMarkerSeq + 1
        : 0

  const daily: Record<string, SessionDayData> = {}
  for (let index = headerLineIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]!
    if (line.length === 0) continue
    if (!line.includes('"assistant/message"')) continue
    const event = parseJsonObject(line)
    if (event === null) {
      // 活跃会话的尾行可能是写了一半的 JSON，属常态；其余记为解析错误。
      if (index !== lines.length - 1) stats.parseErrors += 1
      continue
    }
    if (event.type !== 'assistant/message') continue
    const data = asRecord(event.data)
    if (data === null) continue
    const seq = typeof event.seq === 'number' ? event.seq : null
    if (seq !== null && seq < firstOwnSeq) continue
    const time = typeof event.time === 'number' ? event.time : null
    const usage = asRecord(data.usage)
    if (usage === null) {
      // 被中断的调用本就没有 provider usage（turn 中止的半成品），属预期内、不可恢复，
      // 不计入漂移告警；只有「非 interrupted 却无 usage」才是真正的解析异常信号。
      if (data.interrupted !== true) stats.missingUsage += 1
      continue
    }
    if (time === null) {
      stats.parseErrors += 1
      continue
    }
    const message = asRecord(data.message)
    const source = message === null ? null : asRecord(message.source)
    const model =
      source !== null && typeof source.model === 'string' && source.model.length > 0
        ? source.model
        : 'unknown'

    const inputTokens = nonNegativeNumber(usage.inputTokens)
    const outputTokens = nonNegativeNumber(usage.outputTokens)
    const cacheReadTokens = nonNegativeNumber(usage.cacheReadTokens)
    const reasoningTokens = nonNegativeNumber(usage.reasoningTokens)
    const totalTokens = nonNegativeNumber(usage.totalTokens)
    if (totalTokens !== inputTokens + cacheReadTokens + outputTokens) stats.identityBroken += 1

    const date = formatDateInTimezone(new Date(time), timezone)
    let day = daily[date]
    if (day === undefined) {
      day = { ...emptyCounter(), models: {} }
      daily[date] = day
    }
    addCounter(day, {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      reasoningTokens,
      totalTokens,
      calls: 1,
    })
    let modelCounter = day.models[model]
    if (modelCounter === undefined) {
      modelCounter = emptyCounter()
      day.models[model] = modelCounter
    }
    addCounter(modelCounter, {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      reasoningTokens,
      totalTokens,
      calls: 1,
    })
  }

  return { sessionId, daily }
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(line))
  } catch {
    return null
  }
}

function addCounter(target: TokenCounter, value: TokenCounter): void {
  target.inputTokens += value.inputTokens
  target.outputTokens += value.outputTokens
  target.cacheReadTokens += value.cacheReadTokens
  target.reasoningTokens += value.reasoningTokens
  target.totalTokens += value.totalTokens
  target.calls += value.calls
}

function cacheHitRate(inputTokens: number, cacheReadTokens: number): number | null {
  const total = inputTokens + cacheReadTokens
  return total > 0 ? cacheReadTokens / total : null
}

function toTokenUsage(counter: TokenCounter): TokenUsage {
  const usage: TokenUsage = {
    inputTokens: counter.inputTokens,
    outputTokens: counter.outputTokens,
    cacheReadTokens: counter.cacheReadTokens,
    cacheCreationTokens: 0,
    totalTokens: counter.totalTokens,
    cacheHitRate: cacheHitRate(counter.inputTokens, counter.cacheReadTokens),
  }
  if (counter.reasoningTokens > 0) usage.reasoningTokens = counter.reasoningTokens
  return usage
}

function listSessionFiles(root: string, stats: ScanStats): SessionFile[] {
  const files: SessionFile[] = []
  const cwdKeys = readdirSync(root, { withFileTypes: true })
  for (const cwdKey of cwdKeys) {
    if (!cwdKey.isDirectory()) continue
    const cwdDir = join(root, cwdKey.name)
    let sessionDirs: Dirent[]
    try {
      sessionDirs = readdirSync(cwdDir, { withFileTypes: true })
    } catch {
      stats.unreadable += 1
      continue
    }
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue
      const directory = join(cwdDir, sessionDir.name)
      let entries: string[]
      try {
        entries = readdirSync(directory)
      } catch {
        stats.unreadable += 1
        continue
      }
      let best: { name: string; version: number } | null = null
      for (const name of entries) {
        const match = SESSION_FILE_PATTERN.exec(name)
        if (match === null) continue
        const version = match[1] === undefined ? 0 : Number(match[1])
        if (best === null || version > best.version) best = { name, version }
      }
      if (best === null) continue
      const path = join(directory, best.name)
      try {
        const stat = statSync(path)
        files.push({ path, mtimeMs: stat.mtimeMs, size: stat.size })
      } catch {
        stats.unreadable += 1
      }
    }
  }
  return files
}

function defaultShardRunner(): DeepSeekHarnessShardRunner {
  return (request) =>
    new Promise((resolve, reject) => {
      const { executable, argsPrefix } = resolveSelfInvocation()
      const args = [...argsPrefix, '__internal', 'dsh-usage-scan', '--timezone', request.timezone]
      if (request.maxFileBytes !== undefined) {
        args.push('--max-file-bytes', String(request.maxFileBytes))
      }
      const child = spawn(executable, args, {
        cwd: getBeecodeaiDir(),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let stdoutBytes = 0
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length
        if (stdoutBytes > MAX_SESSION_FILE_BYTES) {
          child.kill('SIGTERM')
          reject(new Error('dsh-usage-scan output exceeded the limit'))
          return
        }
        stdout.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) {
          const detail = Buffer.concat(stderr).toString('utf8').trim()
          reject(new Error(`dsh-usage-scan exited with code ${code}${detail ? `: ${detail}` : ''}`))
          return
        }
        try {
          resolve(JSON.parse(Buffer.concat(stdout).toString('utf8')) as ScanOutcome)
        } catch (error) {
          reject(new Error('dsh-usage-scan returned invalid JSON', { cause: error }))
        }
      })
      child.stdin.on('error', () => undefined)
      child.stdin.end(request.paths.join('\n') + (request.paths.length > 0 ? '\n' : ''))
    })
}

function splitIntoShards(files: SessionFile[], shardCount: number): SessionFile[][] {
  const ordered = [...files].sort((a, b) => b.size - a.size || a.path.localeCompare(b.path))
  const shards: SessionFile[][] = Array.from({ length: shardCount }, () => [])
  ordered.forEach((file, index) => {
    shards[index % shardCount]!.push(file)
  })
  return shards.filter((shard) => shard.length > 0)
}

async function scanFiles(
  files: SessionFile[],
  range: UsageRange,
  options: Required<
    Pick<
      DeepSeekHarnessUsageOptions,
      'maxFileBytes' | 'shardRunner' | 'shardFileThreshold' | 'shardByteThreshold' | 'maxShards'
    >
  >,
  warnings: string[],
): Promise<ScanOutcome> {
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  const shouldShard =
    files.length >= options.shardFileThreshold || totalBytes >= options.shardByteThreshold
  if (!shouldShard) {
    return scanDeepSeekHarnessFiles({
      paths: files.map((file) => file.path),
      timezone: range.timezone,
      maxFileBytes: options.maxFileBytes,
    })
  }

  const shardCount = Math.max(1, Math.min(options.maxShards, cpus().length))
  const shards = splitIntoShards(files, shardCount)
  if (shards.length <= 1) {
    return scanDeepSeekHarnessFiles({
      paths: files.map((file) => file.path),
      timezone: range.timezone,
      maxFileBytes: options.maxFileBytes,
    })
  }
  try {
    const outcomes = await Promise.all(
      shards.map((shard) =>
        options.shardRunner({
          paths: shard.map((file) => file.path),
          timezone: range.timezone,
          maxFileBytes: options.maxFileBytes,
        }),
      ),
    )
    const sessions: ScannedSession[] = []
    const stats = emptyScanStats()
    for (const outcome of outcomes) {
      sessions.push(...outcome.sessions)
      mergeScanStats(stats, outcome.stats)
    }
    return { sessions, stats }
  } catch (error) {
    warnings.push(
      `deepseekharness: 分片扫描失败，已回退串行（${error instanceof Error ? error.message : String(error)}）`,
    )
    return scanDeepSeekHarnessFiles({
      paths: files.map((file) => file.path),
      timezone: range.timezone,
      maxFileBytes: options.maxFileBytes,
    })
  }
}

function buildWarnings(stats: ScanStats, extra: string[]): string[] {
  const warnings = [...extra]
  const unparsable =
    stats.unreadable + stats.missingHeader + stats.parseErrors + stats.identityMismatch
  if (unparsable > 0) warnings.push(`deepseekharness: 跳过 ${unparsable} 个无法解析的会话日志`)
  if (stats.oversize > 0)
    warnings.push(`deepseekharness: 跳过 ${stats.oversize} 个超过 64 MiB 的会话日志`)
  if (stats.unknownVersion > 0) {
    warnings.push(`deepseekharness: ${stats.unknownVersion} 个会话日志为未知版本，已按兼容模式解析`)
  }
  if (stats.missingUsage > 0) {
    warnings.push(`deepseekharness: ${stats.missingUsage} 条 assistant 消息缺少 usage，已跳过`)
  }
  if (stats.identityBroken > 0) {
    warnings.push(
      `deepseekharness: ${stats.identityBroken} 条 usage 的 totalTokens 与 input+cacheRead+output 不一致，按原值汇总`,
    )
  }
  if (stats.seededWithoutSeedLength > 0) {
    warnings.push(
      `deepseekharness: ${stats.seededWithoutSeedLength} 个 fork 会话缺少 seedLength，边界无法确定，可能重复计数`,
    )
  }
  if (warnings.length <= MAX_WARNINGS) return warnings
  return [
    ...warnings.slice(0, MAX_WARNINGS),
    `deepseekharness: …还有 ${warnings.length - MAX_WARNINGS} 条告警`,
  ]
}

export function createDeepSeekHarnessUsageCollector(
  options: DeepSeekHarnessUsageOptions = {},
): NativeUsageCollector {
  const resolved = {
    maxFileBytes: options.maxFileBytes ?? MAX_SESSION_FILE_BYTES,
    shardRunner: options.shardRunner ?? defaultShardRunner(),
    shardFileThreshold: options.shardFileThreshold ?? SHARD_FILE_THRESHOLD,
    shardByteThreshold: options.shardByteThreshold ?? SHARD_BYTE_THRESHOLD,
    maxShards: options.maxShards ?? MAX_SHARDS,
  }

  return async (range): Promise<UsageSourceCollection> => {
    const root = options.sessionsRoot ?? resolveDeepSeekHarnessSessionsRoot()
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw new DeepSeekHarnessUsageUnavailableError(
        `DeepSeek Harness sessions directory not found: ${root}`,
      )
    }

    const warnings: string[] = []
    const listingStats = emptyScanStats()
    const allFiles = listSessionFiles(root, listingStats)
    if (allFiles.length === 0) {
      warnings.push('deepseekharness: 未发现会话日志，DSH 版本可能改变了存储格式')
    }

    const sinceEpochMs = startOfDayEpochMs(range.since, range.timezone)
    const inWindow = allFiles.filter((file) => file.mtimeMs >= sinceEpochMs)
    const outcome = await scanFiles(inWindow, range, resolved, warnings)
    mergeScanStats(outcome.stats, listingStats)

    const days = new Map<string, { counter: TokenCounter; models: Map<string, TokenCounter> }>()
    const sessions: UsageSessionUsage[] = []
    for (const scanned of outcome.sessions) {
      const sessionCounter = emptyCounter()
      for (const date of Object.keys(scanned.daily)) {
        if (date < range.since || date > range.until) continue
        const day = scanned.daily[date]!
        let aggregate = days.get(date)
        if (aggregate === undefined) {
          aggregate = { counter: emptyCounter(), models: new Map() }
          days.set(date, aggregate)
        }
        addCounter(aggregate.counter, day)
        for (const model of Object.keys(day.models)) {
          let modelCounter = aggregate.models.get(model)
          if (modelCounter === undefined) {
            modelCounter = emptyCounter()
            aggregate.models.set(model, modelCounter)
          }
          addCounter(modelCounter, day.models[model]!)
        }
        addCounter(sessionCounter, day)
      }
      if (sessionCounter.calls > 0) {
        sessions.push({
          source: 'deepseekharness',
          sessionId: scanned.sessionId,
          ...toTokenUsage(sessionCounter),
        })
      }
    }

    const totalCounter = emptyCounter()
    const allModels = new Map<string, TokenCounter>()
    const daily: UsageDailyRow[] = []
    for (const [date, day] of [...days.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      addCounter(totalCounter, day.counter)
      for (const [model, counter] of day.models) {
        const aggregate = allModels.get(model) ?? emptyCounter()
        addCounter(aggregate, counter)
        allModels.set(model, aggregate)
      }
      daily.push({ date, ...toTokenUsage(day.counter), callCount: day.counter.calls })
    }

    const models: UsageModelRow[] = [...allModels.entries()]
      .map(([model, counter]) => ({ model, ...toTokenUsage(counter) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))

    const report: UsageSourceReport = {
      source: 'deepseekharness',
      status: 'ok',
      totals: toTokenUsage(totalCounter),
      daily,
      models,
      callCount: totalCounter.calls,
    }
    return {
      report,
      sessions,
      warnings: buildWarnings(outcome.stats, warnings),
    }
  }
}

/** `__internal dsh-usage-scan` 的实现：stdin 读文件清单，stdout 输出分片扫描结果。 */
export async function runDeepSeekHarnessUsageScanCli(
  input: NodeJS.ReadableStream,
  output: NodeJS.WriteStream,
  options: { timezone: string; maxFileBytes?: number },
): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of input)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  const paths = Buffer.concat(chunks)
    .toString('utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const outcome = scanDeepSeekHarnessFiles({
    paths,
    timezone: options.timezone,
    maxFileBytes: options.maxFileBytes,
  })
  output.write(`${JSON.stringify(outcome)}\n`)
}
