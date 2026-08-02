import { z } from 'zod'
import type { AgentRow } from '../db/agents'
import type { SessionRow } from '../db/sessions'
import type { TaskRow } from '../db/tasks'

export type UsageSource = 'claude' | 'codex'
export type UsageReportKind = 'daily' | 'session'

export type UsageCommandRunner = (
  source: UsageSource,
  report: UsageReportKind,
  range: { since: string; until: string; timezone: string },
) => Promise<unknown>

export interface TokenUsage {
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_creation_tokens: number
  total_tokens: number
  cache_hit_rate: number | null
}

export interface UsageDailyRow extends TokenUsage {
  date: string
}

export interface UsageModelRow extends TokenUsage {
  model: string
}

export type UsageSourceReport =
  | {
      source: UsageSource
      status: 'ok'
      totals: TokenUsage
      daily: UsageDailyRow[]
      models: UsageModelRow[]
    }
  | { source: UsageSource; status: 'error'; error: string }

export interface UsageTaskRow extends TokenUsage {
  task_id: string
  task_title: string
  agent_id: string
  agent_display_name: string
  runtime_type: string
  session_count: number
}

export interface UsageReport {
  generated_at: number
  duration_ms: number
  since: string
  until: string
  timezone: string
  ccusage_version: string
  sources: UsageSourceReport[]
  task_usage: UsageTaskRow[]
  attribution: {
    matched_sessions: number
    total_sessions: number
    matched_tokens: number
    total_session_tokens: number
    session_token_coverage: number | null
  }
}

export interface GenerateUsageParams {
  days: 7 | 14 | 30
  timezone: string
  now?: Date
}

export interface GenerateUsageDependencies {
  runCommand: UsageCommandRunner
  sessions: SessionRow[]
  tasks: TaskRow[]
  agents: AgentRow[]
  ccusageVersion?: string
}

const TokenFieldsSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheCreationTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
})

const ClaudeModelSchema = z.object({
  modelName: z.string().min(1),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheCreationTokens: z.number().nonnegative(),
})

const ClaudeDailySchema = z.object({
  daily: z.array(
    TokenFieldsSchema.extend({
      date: z.string().min(1),
      modelBreakdowns: z.array(ClaudeModelSchema).default([]),
    }),
  ),
  totals: TokenFieldsSchema.nullable(),
})

const CodexModelSchema = TokenFieldsSchema.extend({
  reasoningOutputTokens: z.number().nonnegative().optional(),
  isFallback: z.boolean().optional(),
})

const CodexDailySchema = z.object({
  daily: z.array(
    TokenFieldsSchema.extend({
      date: z.string().min(1),
      models: z.record(z.string(), CodexModelSchema).default({}),
    }),
  ),
  totals: TokenFieldsSchema.extend({
    reasoningOutputTokens: z.number().nonnegative().optional(),
  }).nullable(),
})

const SessionRowSchema = TokenFieldsSchema.extend({
  sessionId: z.string().min(1),
})

const SessionReportSchema = z.object({
  sessions: z.array(SessionRowSchema),
  totals: TokenFieldsSchema.nullable(),
})

interface NormalizedSession extends TokenUsage {
  source: UsageSource
  sessionId: string
}

const EMPTY_USAGE: TokenUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  total_tokens: 0,
  cache_hit_rate: null,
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

  for (const source of ['claude', 'codex'] as const) {
    try {
      const dailyRaw = await dependencies.runCommand(source, 'daily', range)
      const sessionRaw = await dependencies.runCommand(source, 'session', range)
      const normalized = normalizeSource(source, dailyRaw, sessionRaw)
      sources.push(normalized.source)
      normalizedSessions.push(...normalized.sessions)
    } catch (error) {
      sources.push({
        source,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const attribution = attributeSessions(
    normalizedSessions,
    dependencies.sessions,
    dependencies.tasks,
    dependencies.agents,
  )

  return {
    generated_at: now.getTime(),
    duration_ms: Date.now() - startedAt,
    since,
    until,
    timezone: params.timezone,
    ccusage_version: dependencies.ccusageVersion ?? 'unknown',
    sources,
    task_usage: attribution.taskUsage,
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
        dailyReport.daily.flatMap((row) =>
          Object.entries(row.models).map(([model, usage]) => ({ model, ...toTokenUsage(usage) })),
        ),
      ),
    },
    sessions,
  }
}

function toTokenUsage(raw: z.infer<typeof TokenFieldsSchema>): TokenUsage {
  const inputTotal = raw.inputTokens + raw.cacheReadTokens
  return {
    input_tokens: raw.inputTokens,
    output_tokens: raw.outputTokens,
    cache_read_tokens: raw.cacheReadTokens,
    cache_creation_tokens: raw.cacheCreationTokens,
    total_tokens: raw.totalTokens,
    cache_hit_rate: inputTotal > 0 ? raw.cacheReadTokens / inputTotal : null,
  }
}

function aggregateModels(rows: UsageModelRow[]): UsageModelRow[] {
  const models = new Map<string, Omit<UsageModelRow, 'model' | 'cache_hit_rate'>>()
  for (const row of rows) {
    const current = models.get(row.model) ?? {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      total_tokens: 0,
    }
    current.input_tokens += row.input_tokens
    current.output_tokens += row.output_tokens
    current.cache_read_tokens += row.cache_read_tokens
    current.cache_creation_tokens += row.cache_creation_tokens
    current.total_tokens += row.total_tokens
    models.set(row.model, current)
  }

  return [...models.entries()]
    .map(([model, usage]) => ({
      model,
      ...usage,
      cache_hit_rate: cacheHitRate(usage.input_tokens, usage.cache_read_tokens),
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens)
}

function attributeSessions(
  usageSessions: NormalizedSession[],
  dbSessions: SessionRow[],
  tasks: TaskRow[],
  agents: AgentRow[],
): {
  taskUsage: UsageTaskRow[]
  summary: UsageReport['attribution']
} {
  const sessionByClaudeId = new Map<string, SessionRow>()
  const sessionByRuntimeId = new Map<string, SessionRow>()
  for (const session of dbSessions) {
    sessionByClaudeId.set(session.id, session)
    if (session.runtime_session_id) sessionByRuntimeId.set(session.runtime_session_id, session)
  }

  const taskById = new Map(tasks.map((task) => [task.id, task]))
  const agentById = new Map(agents.map((agent) => [agent.id, agent]))
  const groups = new Map<string, UsageTaskRow>()
  let matchedSessions = 0
  let matchedTokens = 0

  for (const usage of usageSessions) {
    const externalId =
      usage.source === 'codex' ? extractCodexThreadId(usage.sessionId) : usage.sessionId
    const session =
      usage.source === 'claude'
        ? (sessionByRuntimeId.get(externalId) ?? sessionByClaudeId.get(externalId))
        : sessionByRuntimeId.get(externalId)
    if (!session) continue

    matchedSessions += 1
    matchedTokens += usage.total_tokens
    const key = `${session.task_id}\u0000${session.agent_id}\u0000${session.runtime_type}`
    const current = groups.get(key) ?? {
      task_id: session.task_id,
      task_title: taskById.get(session.task_id)?.title ?? session.task_id,
      agent_id: session.agent_id,
      agent_display_name: agentById.get(session.agent_id)?.display_name || session.agent_id,
      runtime_type: session.runtime_type,
      session_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      total_tokens: 0,
      cache_hit_rate: null,
    }
    current.session_count += 1
    current.input_tokens += usage.input_tokens
    current.output_tokens += usage.output_tokens
    current.cache_read_tokens += usage.cache_read_tokens
    current.cache_creation_tokens += usage.cache_creation_tokens
    current.total_tokens += usage.total_tokens
    current.cache_hit_rate = cacheHitRate(current.input_tokens, current.cache_read_tokens)
    groups.set(key, current)
  }

  const totalSessionTokens = usageSessions.reduce((sum, session) => sum + session.total_tokens, 0)
  return {
    taskUsage: [...groups.values()].sort((a, b) => b.total_tokens - a.total_tokens),
    summary: {
      matched_sessions: matchedSessions,
      total_sessions: usageSessions.length,
      matched_tokens: matchedTokens,
      total_session_tokens: totalSessionTokens,
      session_token_coverage: totalSessionTokens > 0 ? matchedTokens / totalSessionTokens : null,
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
