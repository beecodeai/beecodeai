/**
 * Runtime REST API 类型 — runtime/listModels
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

/** runtime/listModels 响应 */
export interface RuntimeListModelsResponse {
  /** 该 Runtime 是否支持内置模型 */
  supported: boolean
  /** 用户是否已登录（仅 supported=true 时有意义） */
  loggedIn: boolean
  /** 登录账号信息 */
  account: { email?: string; organization?: string } | null
  /** 可用模型列表，第一项为默认模型（value=""） */
  models: RuntimeModelInfo[]
  /** 空态提示文案（supported=false / 未登录 / 获取失败时由后端填充） */
  emptyMessage: string
}
