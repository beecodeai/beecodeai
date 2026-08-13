export type AgentMemoryMaintainer = 'human' | 'agent'
export type AgentMemoryStatus = 'active' | 'overflow' | 'forgotten'

export interface AgentMemoryResponse {
  id: number
  agentId: string
  content: string
  maintainedBy: AgentMemoryMaintainer
  createdTaskId: string | null
  lastUsedTaskId: string | null
  lastActivatedAt: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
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
