/**
 * Team 类型 — 团队 RPC API
 */

export type TeamUserStatus = 'active' | 'disabled' | 'unknown'
export type TeamMemberRole = 'maintainer' | 'member'
export type TeamAgentStatus = 'active' | 'unavailable' | 'unknown'

export interface TeamOwner {
  userId: number
  displayName: string | null
  email: string | null
  status: TeamUserStatus | null
}

export interface TeamMember {
  userId: number
  role: TeamMemberRole
  displayName: string
  email: string
  status: TeamUserStatus
}

export interface TeamAgent {
  agentId: number
  name: string | null
  computerId: number | null
  ownerUserId: number | null
  status: TeamAgentStatus
  ownerStatus?: 'active' | 'disabled'
}

export interface TeamBase {
  id: number
  name: string
  description: string | null
  ownerUserId: number
  createdAt: number
  updatedAt: number
}

export interface TeamListResponse extends TeamBase {
  repoCount: number
  openTaskCount: number
  canGovern: boolean
}

export interface TeamResponse extends TeamBase {
  repoCount: number
  openTaskCount: number
  taskCount: number
  memberCount: number
  memoryCount: number
  canGovern: boolean
  owner: TeamOwner | null
  members: TeamMember[]
  agents: TeamAgent[]
}

export interface CreateTeamParams {
  name: string
  description?: string | null
}

export interface UpdateTeamParams {
  id: number
  name?: string
  description?: string | null
  ownerUserId?: number
}

export interface AddTeamMemberParams {
  teamId: number
  userId: number
  role?: TeamMemberRole
}

export interface RemoveTeamMemberParams {
  teamId: number
  userId: number
}

export interface AddTeamAgentParams {
  teamId: number
  agentId: number
}

export interface RemoveTeamAgentParams {
  teamId: number
  agentId: number
}

export type TeamGiteaAccessState =
  | 'no-builtin-repos'
  | 'not-configured'
  | 'not-enabled'
  | 'enabled'
  | 'unavailable'

export interface TeamGiteaPendingLogin {
  userId: number
  name: string
}

/** team/giteaAccess：团队成员可见的实时访问状态。 */
export interface TeamGiteaAccess {
  state: TeamGiteaAccessState
  enabledCount: number
  pendingLogins: TeamGiteaPendingLogin[]
  unsyncedCount: number
  syncError: string | null
  message: string | null
}

/** team/syncGiteaAccess：负责人手动收敛的结果。 */
export interface SyncTeamGiteaAccessResult {
  ok: boolean
  teamCreated: boolean
  membersAdded: number
  membersRemoved: number
  reposAttached: number
  staleReposRemoved: number
  pendingLogins: TeamGiteaPendingLogin[]
  error: { code: string; message: string } | null
}
