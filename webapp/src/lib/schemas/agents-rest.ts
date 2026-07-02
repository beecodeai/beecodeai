/**
 * Agent 类型 — daemon REST API 的 Agent 响应
 */

export interface AgentResponse {
  id: string
  provider_id: string
  description: string
  runtime_type: string
  order: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

export interface CreateAgentParams {
  id: string
  provider_id?: string
  description?: string
  /** Runtime 类型，默认 'claude'。创建后不可修改 */
  runtime_type?: string
  order?: number | null
}

export interface UpdateAgentParams {
  provider_id?: string
  description?: string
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
