/**
 * Agent 类型 — daemon REST API 的 Agent 响应
 */

export interface AgentResponse {
  id: string
  provider_id: string
  builtin_model: string
  description: string
  runtime_type: string
  message_delivery_mode: 'external' | null
  message_delivery_script: string | null
  order: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

export interface CreateAgentParams {
  id: string
  provider_id?: string
  /** Runtime 内置模型名称，与 provider_id 互斥 */
  builtin_model?: string
  description?: string
  /** Runtime 类型，默认 'claude'。创建后不可修改 */
  runtime_type?: string
  message_delivery_mode?: 'external' | null
  message_delivery_script?: string | null
  order?: number | null
}

export interface UpdateAgentParams {
  provider_id?: string
  /** Runtime 内置模型名称，与 provider_id 互斥 */
  builtin_model?: string
  description?: string
  message_delivery_script?: string
  order?: number | null
}

export interface GitInfo {
  branch: string
  isClean: boolean
  statusText: string
}

export interface GitStatusResult {
  gitInfo: GitInfo | null
}
