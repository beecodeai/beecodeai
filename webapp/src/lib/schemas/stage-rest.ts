/**
 * Stage 类型 — Server REST API 的 Stage 响应
 */

export interface StageResponse {
  id: string
  autoComment: string | null
  mentionedAgentIds: string[]
  bossOnly: boolean
  createdAt: number
  updatedAt: number
}

export interface CreateStageParams {
  id: string
  autoComment?: string
  mentionedAgentIds?: string[]
  bossOnly?: boolean
}

export interface UpdateStageParams {
  autoComment?: string
  mentionedAgentIds?: string[]
  bossOnly?: boolean
}

export interface DeleteStageParams {
  id: string
}
