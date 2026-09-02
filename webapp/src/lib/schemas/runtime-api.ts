/**
 * Agent 模型选项 API 类型
 */

/** 单个内置模型条目 */
export interface RuntimeModelInfo {
  /** 模型标识（value），空字符串表示默认模型 */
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
  /** 可用模型列表，第一项为默认模型（value=""） */
  items: RuntimeModelInfo[]
  /** 空态提示文案（supported=false / 未登录 / 获取失败时由后端填充） */
  emptyMessage: string
}

export interface AgentModelOptions {
  modelApis: import('./provider-api').ModelApi[]
  builtinModels: BuiltinModels
  reasoningEfforts: Array<string | null>
}
