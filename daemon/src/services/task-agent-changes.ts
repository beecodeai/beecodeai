export type TaskRole = 'executor' | 'reviewer'

export type AppliedTaskAgentChange =
  | { action: 'assign_agent'; agentId: number }
  | { action: 'pause_agent'; agentId: number; fromStatus: 'active'; toStatus: 'paused' }
  | { action: 'resume_agent'; agentId: number; fromStatus: 'paused'; toStatus: 'active' }
  | { action: 'remove_agent'; agentId: number; fromStatus: 'active' | 'paused' }
  | {
      action: 'assign_role'
      role: TaskRole
      fromAgentId: number | null
      toAgentId: number | null
    }
