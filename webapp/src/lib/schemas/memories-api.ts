export type MemoryScope = 'agent' | 'repo'
export type AgentMemoryMaintainer = 'human' | 'agent'
export type AgentMemoryStatus = 'active' | 'overflow' | 'forgotten'

export interface AgentMemoryResponse {
  id: number
  scope: MemoryScope
  agentId: number | null
  repoId: number | null
  content: string
  maintainedBy: AgentMemoryMaintainer
  createdTaskId: number | null
  createdAgentId: number | null
  lastUsedTaskId: number | null
  usedTaskCount: number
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
export interface MemoryEffectiveContext {
  capacityChars: number
  usedChars: number
}
export interface AgentMemoryState {
  effectiveContexts: Partial<Record<MemoryScope, MemoryEffectiveContext>>
  items: AgentMemoryView[]
}
export interface AgentMemoryMutationState {
  affectedMemoryIds: number[]
}
