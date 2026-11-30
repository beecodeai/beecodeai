import type { HttpClient } from '../http-transport.js'

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalTokens: number
  cacheHitRate: number | null
  reasoningTokens?: number
}

export interface UsageDailyRow extends TokenUsage {
  date: string
  callCount?: number
}

export interface UsageModelRow extends TokenUsage {
  model: string
}

export type UsageSource =
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'goose'
  | 'pi'
  | 'qwencode'
  | 'kimicode'
  | 'codebuddy'
  | 'mimocode'
  | 'deepseekharness'

export type UsageSourceReport =
  | {
      source: UsageSource
      status: 'ok'
      totals: TokenUsage
      daily: UsageDailyRow[]
      models: UsageModelRow[]
      callCount?: number
    }
  | { source: UsageSource; status: 'unavailable' }
  | { source: UsageSource; status: 'error'; error: string }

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
  warnings?: string[]
}

export interface CcusageStatus {
  installable: boolean
  available: boolean
  version?: string
  installing: boolean
  error?: string
}

export class UsageModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  generate(params: { computerId: number; days: 7 | 14 | 30 }): Promise<UsageReport> {
    return this.#http.post<UsageReport>('usage/generate', { ...params }, 70_000)
  }

  ccusageStatus(params: { computerId: number }): Promise<CcusageStatus> {
    return this.#http.post<CcusageStatus>('usage/ccusageStatus', params)
  }

  ccusageInstall(params: { computerId: number }): Promise<{ installing: boolean }> {
    return this.#http.post<{ installing: boolean }>('usage/ccusageInstall', params)
  }
}
