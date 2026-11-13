/**
 * Agent 模型选项 API 类型
 */

/** 单个内置模型条目 */
export interface RuntimeModelInfo {
  /** Runtime 官方模型标识 */
  value: string
  /** 显示名称 */
  displayName: string
  /** 描述信息 */
  description: string
}

/** Runtime 内置模型选项 */
export interface BuiltinModels {
  /** 该 Runtime 是否支持内置模型 */
  supported: boolean
  /** 用户是否已登录（仅 supported=true 时有意义） */
  loggedIn: boolean
  /** 登录账号信息 */
  account: { email?: string; organization?: string } | null
  /** 当前登录账号可用的官方模型列表 */
  items: RuntimeModelInfo[]
  /** 空态提示文案（supported=false / 未登录 / 获取失败时由后端填充） */
  emptyMessage: string
}

export type CodeBuddyAuthEnvironment = 'internal' | 'external'
export type CodeBuddyAuthStatus = 'pending' | 'succeeded' | 'failed' | 'expired'

export interface CodeBuddyAuthStartResult {
  attemptId: string
  authUrl: string
  expiresAt: number
}

export interface CodeBuddyAuthStatusResult {
  status: CodeBuddyAuthStatus
  error?: string
}

export type ContextCompactionCapability =
  | {
      supported: true
      defaultPercent: number
      minPercent: number
      maxPercent: number
      maxEffectivePercent: number
      maxEffectiveReserveTokens: number | null
      effectiveWindowLimitTokens: number | null
      maxPercentWithoutWindow: number | null
      requiresContextWindow: boolean
    }
  | { supported: false }

export interface AgentModelOptions {
  modelApis: import('./provider-api').ModelApi[]
  /** 老 Daemon 不返回；缺省时回退 modelApis[0]。 */
  defaultModelApi?: import('./provider-api').ModelApi
  /** 老 Daemon 不返回该字段；缺省即无 provider 推荐/默认窗口。 */
  providerRecommendations?: Array<{
    providerId: number
    modelApi: import('./provider-api').ModelApi | null
    defaultContextWindows: Partial<Record<import('./provider-api').ModelApi, number>> | null
  }>
  builtinModels: BuiltinModels
  reasoningEfforts: Array<string | null>
  /** 老 Daemon 不返回该字段；缺省即不限制协议。 */
  reasoningEffortModelApis?: Array<import('./provider-api').ModelApi>
  /** 老 Daemon 不返回该字段；缺省即不支持压缩阈值。 */
  contextCompaction?: ContextCompactionCapability
  /** 老 Daemon 不返回该字段；缺省即没有工具模式候选。 */
  toolsModes?: Array<'native' | 'ptc'>
}
