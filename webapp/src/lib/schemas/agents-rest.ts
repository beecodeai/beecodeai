/**
 * Agent 类型 — daemon REST API 的 Agent 响应
 */

export interface AgentResponse {
  id: string
  provider_id: string
  description: string
  deleted_at: number | null
  created_at: number
  updated_at: number
}

export interface CreateAgentParams {
  id: string
  provider_id?: string
  description?: string
}

export interface UpdateAgentParams {
  provider_id?: string
  description?: string
}

export interface GitInfo {
  branch: string
  isClean: boolean
  statusText: string
}

export interface GitStatusResult {
  gitInfo: GitInfo | null
}
