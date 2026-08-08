export type AgentMemoryMaintainer = 'human' | 'agent'
export type AgentMemoryStatus = 'active' | 'overflow' | 'forgotten'

export interface AgentMemoryResponse {
  id: number
  agent_id: string
  content: string
  maintained_by: AgentMemoryMaintainer
  created_task_id: string | null
  last_used_task_id: string | null
  last_activated_at: number
  created_at: number
  updated_at: number
  deleted_at: number | null
}

export interface AgentMemoryView extends AgentMemoryResponse {
  status: AgentMemoryStatus
  rank: number | null
  content_chars: number
}

export interface AgentMemoryState {
  effective_context: {
    capacity_chars: number
    used_chars: number
  }
  memories: AgentMemoryView[]
}

export interface AgentMemoryMutationState extends AgentMemoryState {
  affected_memory_ids: number[]
}
