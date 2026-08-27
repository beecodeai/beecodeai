import { CcusageUnavailableError } from './ccusage-runner'
import {
  ClaudeDailySchema,
  CodexDailySchema,
  SessionReportSchema,
  type TokenFieldsInput,
} from './usage-report-schemas'
import type {
  GenerateUsageDependencies,
  GenerateUsageParams,
  LocalUsageSession,
  TokenUsage,
  UsageAgent,
  UsageModelRow,
  UsageReport,
  UsageSource,
  UsageSourceReport,
  UsageTask,
  UsageTaskRow,
} from './usage-report-types'

export type * from './usage-report-types'

interface NormalizedSession extends TokenUsage {
  source: UsageSource
  sessionId: string
}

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

  for (const source of dependencies.sources ?? ['claude', 'codex']) {
    try {
      const dailyRaw = await dependencies.runCommand(source, 'daily', range)
      const sessionRaw = await dependencies.runCommand(source, 'session', range)
      const normalized = normalizeSource(source, dailyRaw, sessionRaw)
      sources.push(normalized.source)
      normalizedSessions.push(...normalized.sessions)
    } catch (error) {
      if (error instanceof CcusageUnavailableError) {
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
  }
}

function normalizeSource(
  source: UsageSource,
  dailyRaw: unknown,
  sessionRaw: unknown,
): { source: UsageSourceReport; sessions: NormalizedSession[] } {
  const sessionReport = SessionReportSchema.parse(sessionRaw)
  const sessions = sessionReport.sessions.map((row) => ({
    source,
    sessionId: row.sessionId,
    ...toTokenUsage(row),
  }))

  if (source === 'claude') {
    const dailyReport = ClaudeDailySchema.parse(dailyRaw)
    return {
      source: {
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
    }
  }

  const dailyReport = CodexDailySchema.parse(dailyRaw)
  return {
    source: {
      source,
      status: 'ok',
      totals: dailyReport.totals ? toTokenUsage(dailyReport.totals) : { ...EMPTY_USAGE },
      daily: dailyReport.daily.map((row) => ({ date: row.date, ...toTokenUsage(row) })),
      models: aggregateModels(
        dailyReport.daily.flatMap((row) => [
          ...Object.entries(row.models).map(([model, usage]) => ({
            model,
            ...toTokenUsage(usage),
          })),
          ...row.modelBreakdowns.map((model) => ({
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
        ]),
      ),
    },
    sessions,
  }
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
    const runtimeType =
      usage.source === 'qwen' ? 'qwencode' : usage.source === 'kimi' ? 'kimicode' : usage.source
    const session = sessionByRuntimeId.get(`${runtimeType}\u0000${externalId}`)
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

function formatDateInTimezone(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

function subtractCalendarDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number)
  const value = new Date(Date.UTC(year!, month! - 1, day! - days))
  return value.toISOString().slice(0, 10)
}
