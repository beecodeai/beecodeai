export type MemoryScope = 'agent' | 'repo'
export type AgentMemoryMaintainer = 'human' | 'agent'
export type AgentMemoryStatus = 'active' | 'overflow' | 'forgotten'

export interface AgentMemoryResponse {
  id: number
  scope: MemoryScope
  memoryPoolId: number | null
  repoId: number | null
  name: string | null
  content: string
  maintainedBy: AgentMemoryMaintainer
  createdTaskId: number | null
  createdTaskRepoName?: string | null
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
  contentTokens: number
  reinforceNotes: Array<{ taskId: number; note: string; agentId: number; createdAt: number }>
}
export interface MemoryEffectiveContext {
  capacityTokens: number
  usedTokens: number
  totalTokens?: number
}
export interface AgentMemoryState {
  effectiveContexts: Partial<Record<MemoryScope, MemoryEffectiveContext>>
  items: AgentMemoryView[]
}
export interface AgentMemoryMutationState {
  affectedMemoryIds: number[]
}
