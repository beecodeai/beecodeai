/**
 * Stage 类型 — Server REST API 的 Stage 响应
 */

export interface StageResponse {
  id: string
  auto_comment: string | null
  mentioned_agent_ids: string[]
  boss_only: boolean
  created_at: number
  updated_at: number
}

export interface CreateStageParams {
  id: string
  auto_comment?: string
  mentioned_agent_ids?: string[]
  boss_only?: boolean
}

export interface UpdateStageParams {
  auto_comment?: string
  mentioned_agent_ids?: string[]
  boss_only?: boolean
}

export interface DeleteStageParams {
  id: string
}
