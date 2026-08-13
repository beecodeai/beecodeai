import type { HttpClient } from '../http-transport.js'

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
      source: 'claude' | 'codex'
      status: 'ok'
      totals: TokenUsage
      daily: UsageDailyRow[]
      models: UsageModelRow[]
    }
  | { source: 'claude' | 'codex'; status: 'error'; error: string }

export interface UsageTaskRow extends TokenUsage {
  taskId: string
  task_title: string
  agentId: string
  agent_displayName: string
  runtimeType: string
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
    matchedSessions: number
    totalSessions: number
    matched_tokens: number
    total_session_tokens: number
    session_token_coverage: number | null
  }
}

export class UsageModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  generate(params: { computerId: string; days: 7 | 14 | 30 }): Promise<UsageReport> {
    return this.#http.post<UsageReport>('usage/generate', { ...params }, 70_000)
  }
}
