import { CcusageUnavailableError } from './ccusage-runner'
import { DeepSeekHarnessUsageUnavailableError } from './deepseekharness-usage'
import { formatDateInTimezone, subtractCalendarDays } from './usage-date'
import {
  ClaudeDailySchema,
  CodexDailySchema,
  SessionReportSchema,
  type TokenFieldsInput,
} from './usage-report-schemas'
import type {
  CcusageSource,
  GenerateUsageDependencies,
  GenerateUsageParams,
  LocalUsageSession,
  TokenUsage,
  UsageAgent,
  UsageModelRow,
  UsageReport,
  UsageSessionUsage,
  UsageSourceCollection,
  UsageSourceReport,
  UsageTask,
  UsageTaskRow,
} from './usage-report-types'

export type * from './usage-report-types'

type NormalizedSession = UsageSessionUsage

const EMPTY_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  totalTokens: 0,
  cacheHitRate: null,
}

export async function generateUsageReport(
  params: GenerateUsageParams,
  dependencies: GenerateUsageDependencies,
): Promise<UsageReport> {
  const startedAt = Date.now()
  const now = params.now ?? new Date()
  const until = formatDateInTimezone(now, params.timezone)
  const since = subtractCalendarDays(until, params.days - 1)
  const range = { since, until, timezone: params.timezone }
  const sources: UsageSourceReport[] = []
  const normalizedSessions: NormalizedSession[] = []
  const warnings: string[] = []

  for (const source of dependencies.sources ?? ['claude', 'codex']) {
    try {
      const collector = dependencies.nativeCollectors?.[source]
      const collection = collector
        ? await collector(range)
        : normalizeSource(
            source as CcusageSource,
            await dependencies.runCommand(source as CcusageSource, 'daily', range),
            await dependencies.runCommand(source as CcusageSource, 'session', range),
          )
      sources.push(collection.report)
      normalizedSessions.push(...collection.sessions)
      warnings.push(...collection.warnings)
    } catch (error) {
      if (
        error instanceof CcusageUnavailableError ||
        error instanceof DeepSeekHarnessUsageUnavailableError
      ) {
        sources.push({ source, status: 'unavailable' })
      } else {
        sources.push({
          source,
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  const attribution = attributeSessions(
    normalizedSessions,
    dependencies.sessions,
    dependencies.tasks,
    dependencies.agents,
  )

  return {
    generatedAt: now.getTime(),
    durationMs: Date.now() - startedAt,
    since,
    until,
    timezone: params.timezone,
    ccusageVersion: dependencies.ccusageVersion ?? 'unknown',
    sources,
    taskUsage: attribution.taskUsage,
    attribution: attribution.summary,
    warnings,
  }
}

function normalizeSource(
  source: CcusageSource,
  dailyRaw: unknown,
  sessionRaw: unknown,
): UsageSourceCollection {
  const sessionReport = SessionReportSchema.parse(sessionRaw)
  const sessions = sessionReport.sessions.map((row) => ({
    source,
    sessionId: row.sessionId,
    ...toTokenUsage(row),
  }))

  if (source === 'claude') {
    const dailyReport = ClaudeDailySchema.parse(dailyRaw)
    return {
      report: {
        source,
        status: 'ok',
        totals: dailyReport.totals ? toTokenUsage(dailyReport.totals) : { ...EMPTY_USAGE },
        daily: dailyReport.daily.map((row) => ({ date: row.date, ...toTokenUsage(row) })),
        models: aggregateModels(
          dailyReport.daily.flatMap((row) =>
            row.modelBreakdowns.map((model) => ({
              model: model.modelName,
              ...toTokenUsage({
                ...model,
                totalTokens:
                  model.inputTokens +
                  model.outputTokens +
                  model.cacheReadTokens +
                  model.cacheCreationTokens,
              }),
            })),
          ),
        ),
      },
      sessions,
      warnings: [],
    }
  }

  const dailyReport = CodexDailySchema.parse(dailyRaw)
  return {
    report: {
      source,
      status: 'ok',
      totals: dailyReport.totals ? toTokenUsage(dailyReport.totals) : { ...EMPTY_USAGE },
      daily: dailyReport.daily.map((row) => ({ date: row.date, ...toTokenUsage(row) })),
      models: aggregateModels(
        dailyReport.daily.flatMap((row) => [
          ...Object.entries(row.models).map(([model, usage]) => ({
            model: normalizeModelName(source, model),
            ...toTokenUsage(usage),
          })),
          ...row.modelBreakdowns.map((model) => ({
            model: normalizeModelName(source, model.modelName),
            ...toTokenUsage({
              ...model,
              totalTokens:
                model.inputTokens +
                model.outputTokens +
                model.cacheReadTokens +
                model.cacheCreationTokens,
            }),
          })),
        ]),
      ),
    },
    sessions,
    warnings: [],
  }
}

/**
 * pi 的 ccusage 输出给模型名加了 `[pi] ` 前缀；页面已经用来源标签区分，
 * 这里去掉前缀，避免模型行显示成「[pi] glm-5.3-flash  Pi」。
 */
function normalizeModelName(source: CcusageSource, model: string): string {
  return source === 'pi' ? model.replace(/^\[pi\]\s+/, '') : model
}

function toTokenUsage(raw: TokenFieldsInput): TokenUsage {
  const inputTotal = raw.inputTokens + raw.cacheReadTokens
  return {
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    cacheReadTokens: raw.cacheReadTokens,
    cacheCreationTokens: raw.cacheCreationTokens,
    totalTokens: raw.totalTokens,
    cacheHitRate: inputTotal > 0 ? raw.cacheReadTokens / inputTotal : null,
  }
}

function aggregateModels(rows: UsageModelRow[]): UsageModelRow[] {
  const models = new Map<string, Omit<UsageModelRow, 'model' | 'cacheHitRate'>>()
  for (const row of rows) {
    const current = models.get(row.model) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
    }
    current.inputTokens += row.inputTokens
    current.outputTokens += row.outputTokens
    current.cacheReadTokens += row.cacheReadTokens
    current.cacheCreationTokens += row.cacheCreationTokens
    current.totalTokens += row.totalTokens
    models.set(row.model, current)
  }

  return [...models.entries()]
    .map(([model, usage]) => ({
      model,
      ...usage,
      cacheHitRate: cacheHitRate(usage.inputTokens, usage.cacheReadTokens),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
}

function attributeSessions(
  usageSessions: NormalizedSession[],
  dbSessions: LocalUsageSession[],
  tasks: UsageTask[] = [],
  agents: UsageAgent[] = [],
): {
  taskUsage: UsageTaskRow[]
  summary: UsageReport['attribution']
} {
  const sessionByRuntimeId = new Map<string, LocalUsageSession>()
  for (const session of dbSessions) {
    sessionByRuntimeId.set(`${session.runtimeType}\u0000${session.runtimeSessionId}`, session)
  }

  const taskById = new Map(tasks.map((task) => [task.id, task]))
  const agentById = new Map(agents.map((agent) => [agent.id, agent]))
  const groups = new Map<string, UsageTaskRow>()
  let matchedSessions = 0
  let matchedTokens = 0

  for (const usage of usageSessions) {
    const externalId =
      usage.source === 'codex' ? extractCodexThreadId(usage.sessionId) : usage.sessionId
    const session = sessionByRuntimeId.get(`${usage.source}\u0000${externalId}`)
    if (!session) continue

    matchedSessions += 1
    matchedTokens += usage.totalTokens
    const key = `${session.taskId}\u0000${session.agentId}\u0000${session.runtimeType}`
    const current = groups.get(key) ?? {
      taskId: session.taskId,
      taskTitle: taskById.get(session.taskId)?.title ?? String(session.taskId),
      agentId: session.agentId,
      agentName: agentById.get(session.agentId)?.name ?? `Agent #${session.agentId}`,
      runtimeType: session.runtimeType,
      sessionCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
      cacheHitRate: null,
    }
    current.sessionCount += 1
    current.inputTokens += usage.inputTokens
    current.outputTokens += usage.outputTokens
    current.cacheReadTokens += usage.cacheReadTokens
    current.cacheCreationTokens += usage.cacheCreationTokens
    current.totalTokens += usage.totalTokens
    current.cacheHitRate = cacheHitRate(current.inputTokens, current.cacheReadTokens)
    groups.set(key, current)
  }

  const totalSessionTokens = usageSessions.reduce((sum, session) => sum + session.totalTokens, 0)
  return {
    taskUsage: [...groups.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    summary: {
      matchedSessions: matchedSessions,
      totalSessions: usageSessions.length,
      matchedTokens: matchedTokens,
      totalSessionTokens: totalSessionTokens,
      sessionTokenCoverage: totalSessionTokens > 0 ? matchedTokens / totalSessionTokens : null,
    },
  }
}

function extractCodexThreadId(sessionId: string): string {
  const match = sessionId.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
  return match?.[1] ?? sessionId
}

function cacheHitRate(inputTokens: number, cacheReadTokens: number): number | null {
  const total = inputTokens + cacheReadTokens
  return total > 0 ? cacheReadTokens / total : null
}
