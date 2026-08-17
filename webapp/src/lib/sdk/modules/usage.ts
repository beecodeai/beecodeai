import type { HttpClient } from '../http-transport.js'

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
      source: 'claude' | 'codex'
      status: 'ok'
      totals: TokenUsage
      daily: UsageDailyRow[]
      models: UsageModelRow[]
    }
  | { source: 'claude' | 'codex'; status: 'unavailable' }
  | { source: 'claude' | 'codex'; status: 'error'; error: string }

export interface UsageTaskRow extends TokenUsage {
  taskId: number
  taskTitle: string
  agentId: number
  agentName: string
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

export class UsageModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  generate(params: { computerId: number; days: 7 | 14 | 30 }): Promise<UsageReport> {
    return this.#http.post<UsageReport>('usage/generate', { ...params }, 70_000)
  }
}
