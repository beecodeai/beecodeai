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
  contentChars: number
}

export interface AgentMemoryState {
  effectiveContext: {
    capacityChars: number
    usedChars: number
  }
  memories: AgentMemoryView[]
}

export interface AgentMemoryMutationState extends AgentMemoryState {
  affectedMemoryIds: number[]
}
