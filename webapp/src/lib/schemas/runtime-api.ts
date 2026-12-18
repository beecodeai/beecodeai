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
  /** 仅具体内置模型：可选推理强度值（不含默认；缺省/空数组表示无强度选项） */
  reasoningEffortOptions?: string[]
}

/** Runtime 内置模型选项 */
/**
 * 内置模型空态的原因。前端按它决定空态动作：
 * - logged-out：已安装、确认未登录 → 登录入口；
 * - not-installed：引擎没装 / 起不来 → 只给文案（安装引导在引擎字段）；
 * - read-failed：读取模型列表失败 → 重试；
 * - empty：已登录但没有可用模型 → 重试；
 * - ok：有模型。
 */
export type BuiltinModelsStatus = 'ok' | 'logged-out' | 'not-installed' | 'read-failed' | 'empty'

export interface BuiltinModels {
  /** 该 Runtime 是否支持内置模型 */
  supported: boolean
  /** 用户是否已登录（仅 supported=true 时有意义）；读取失败时也如实上报，不一律 false */
  loggedIn: boolean
  /**
   * 空态原因。老 daemon 不返回该字段，前端按 loggedIn 兜底
   * （未登录 → logged-out，否则 empty），不要拿 emptyMessage 文案判断。
   */
  status?: BuiltinModelsStatus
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
  /** SDK 安全网（5 分钟）。 */
  expiresAt: number
  /** 授权链接有效期（发布时刻 + 60 秒）；界面倒计时用。 */
  linkExpiresAt: number
}

export interface CodeBuddyAuthStatusResult {
  status: CodeBuddyAuthStatus
  /** 授权链接发布时刻 + 60 秒（CLI 的 control request 超时）；只用于界面倒计时。 */
  linkExpiresAt?: number
  /** 中文人话，界面直接显示。 */
  error?: string
  /** SDK / CLI 原始错误，只在「查看详情」里展示。 */
  errorDetail?: string
}

export interface CodeBuddyAuthLogoutResult {
  /** true = 退出后确认已无会话；false = 会话仍在。 */
  loggedOut: boolean
}

export type AntigravityAuthSubmitStatus = 'succeeded' | 'failed' | 'expired' | 'cancelled'

export interface AntigravityAuthStartResult {
  attemptId: string
  /** Google 授权页链接。 */
  url: string
  expiresAt: number
}

export interface AntigravityAuthSubmitCodeResult {
  status: AntigravityAuthSubmitStatus
  /** 中文人话，界面直接显示。 */
  error?: string
  /** CLI 原始错误，进详情与复制。 */
  errorDetail?: string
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
  toolsModes?: Array<'native' | 'ptc' | 'codemode'>
}
