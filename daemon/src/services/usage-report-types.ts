export interface LocalUsageSession {
  id: number
  runtimeSessionId: string
  taskId: number
  agentId: number
  runtimeType: string
}

export interface UsageTask {
  id: number
  title: string
}

export interface UsageAgent {
  id: number
  name: string
}

/**
 * 用量来源 = Runtime 类型 id，与 agents.runtimeType、sessionCheckpoints.runtimeType 同域。
 * ccusage 子命令名（如 qwen/kimi）只在 ccusage 适配层内部使用，不进入此类型。
 */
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

/** 这些来源由 daemon 自己的 collector 取数；其余由外部 `ccusage` 提供。 */
export type NativeUsageSource = 'deepseekharness' | 'codebuddy' | 'mimocode'

export type CcusageSource = Exclude<UsageSource, NativeUsageSource>

export type UsageReportKind = 'daily' | 'session'

export interface UsageRange {
  since: string
  until: string
  timezone: string
}

export type UsageCommandRunner = (
  source: CcusageSource,
  report: UsageReportKind,
  range: UsageRange,
) => Promise<unknown>

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  totalTokens: number
  cacheHitRate: number | null
  /** provider 回报的思考 token；未回报时不填（而非 0）。 */
  reasoningTokens?: number
}

export interface UsageDailyRow extends TokenUsage {
  date: string
  callCount?: number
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
  /** Best Effort 告警；空数组表示无告警。 */
  warnings: string[]
}

/** 单个原生会话在统计窗口内的用量；`sessionId` 用于 checkpoint 归因。 */
export interface UsageSessionUsage extends TokenUsage {
  source: UsageSource
  sessionId: string
}

/** 原生取数 collector 的产出，与 ccusage 归一化后的结构对齐。 */
export interface UsageSourceCollection {
  report: UsageSourceReport
  sessions: UsageSessionUsage[]
  warnings: string[]
}

export type NativeUsageCollector = (range: UsageRange) => Promise<UsageSourceCollection>

export interface GenerateUsageParams {
  days: 7 | 14 | 30
  timezone: string
  now?: Date
}

export interface GenerateUsageDependencies {
  runCommand: UsageCommandRunner
  nativeCollectors?: Partial<Record<UsageSource, NativeUsageCollector>>
  sessions: LocalUsageSession[]
  sources?: UsageSource[]
  tasks?: UsageTask[]
  agents?: UsageAgent[]
  ccusageVersion?: string
}
