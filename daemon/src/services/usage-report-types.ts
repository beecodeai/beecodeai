export interface LocalUsageSession {
  id: string
  runtimeSessionId?: string | null
  taskId: string
  agentId: string
  runtimeType: string
}

export interface UsageTask {
  id: string
  title: string
}

export interface UsageAgent {
  id: string
  displayName: string
}

export type UsageSource = 'claude' | 'codex'
export type UsageReportKind = 'daily' | 'session'

export type UsageCommandRunner = (
  source: UsageSource,
  report: UsageReportKind,
  range: { since: string; until: string; timezone: string },
) => Promise<unknown>

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalTokens: number
  cacheHitRate: number | null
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
  taskId: string
  taskTitle: string
  agentId: string
  agentDisplayName: string
  runtimeType: string
  sessionCount: number
}

export interface UsageReport {
  generatedAt: number
  durationMs: number
  since: string
  until: string
  timezone: string
  ccusageVersion: string
  sources: UsageSourceReport[]
  taskUsage: UsageTaskRow[]
  attribution: {
    matchedSessions: number
    totalSessions: number
    matchedTokens: number
    totalSessionTokens: number
    sessionTokenCoverage: number | null
  }
}

export interface GenerateUsageParams {
  days: 7 | 14 | 30
  timezone: string
  now?: Date
}

export interface GenerateUsageDependencies {
  runCommand: UsageCommandRunner
  sessions: LocalUsageSession[]
  tasks: UsageTask[]
  agents: UsageAgent[]
  ccusageVersion?: string
}
