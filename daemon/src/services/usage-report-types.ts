export interface LocalUsageSession {
  id: string
  runtime_session_id?: string | null
  task_id: string
  agent_id: string
  runtime_type: string
}

export interface UsageTask {
  id: string
  title: string
}

export interface UsageAgent {
  id: string
  display_name: string
}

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
  sessions: LocalUsageSession[]
  tasks: UsageTask[]
  agents: UsageAgent[]
  ccusageVersion?: string
}
