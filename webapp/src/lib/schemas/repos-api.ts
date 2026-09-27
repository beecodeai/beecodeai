/**
 * Repo 类型 — 任务驱动 APP 的 Repo RPC API
 */

export type RepoType = 'git' | 'local_path' | 'empty'
export type RepoVisibility = 'internal' | 'private'

export type RepoUserStatus = 'active' | 'disabled'
export type RepoMemberRole = 'maintainer' | 'member'
export type RepoAgentStatus = 'active' | 'unavailable' | 'unknown'

/** 负责人只是 repos.ownerUserId 标记；指向的 user 不存在时 displayName/status 为 null。 */
export interface RepoOwner {
  userId: number
  displayName: string | null
  status: RepoUserStatus | null
}

export interface RepoMember {
  userId: number
  role: RepoMemberRole
  displayName: string
  status: RepoUserStatus
}

export interface RepoAgent {
  agentId: number
  name: string | null
  computerId: number | null
  status: RepoAgentStatus
}

interface RepoBase {
  id: number
  ownerUserId: number | null
  name: string
  repoType: RepoType
  computerId: number | null
  gitUrl: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  localPath: string | null
  allowInitScript: boolean
  /** 该代码库的、任务启动时自动带上的凭证 ID（由归属 + 开关反投影） */
  credentialIds: number[]
  /** 当前用户是否可管理该代码库（负责人/成员/超管） */
  canManage: boolean
  /** 代码库可见性：internal=团队可见；private=仅成员 */
  visibility: RepoVisibility
  /** 当前用户是否可治理该代码库（负责人/超管）；用于显示「更改」入口 */
  canGovern: boolean
  /** 当前用户是否置顶；null = 未置顶（repo/list、repo/get 返回；create/update 不带） */
  pinnedAt?: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface RepoListResponse extends RepoBase {
  /** 成员数 = repoMembers 全部行（与 repo/get.members 同口径） */
  humanMemberCount: number
  /** Agent 数 = status=active 的 Agent 数 */
  agentCount: number
  initSource: 'repo_file' | 'database'
  workdirCacheSource: 'repo_file' | 'database'
}

export interface RepoResponse extends RepoBase {
  owner: RepoOwner | null
  members: RepoMember[]
  agents: RepoAgent[]
  initSh: string | null
  workdirCacheJson: string | null
}

export interface CreateRepoParams {
  name: string
  repoType: RepoType
  computerId?: number | null
  gitUrl?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  localPath?: string | null
  allowInitScript?: boolean
  initSh?: string | null
  workdirCacheJson?: string | null
}

export interface UpdateRepoParams {
  id: number
  computerId?: number | null
  name?: string
  gitUrl?: string
  branch?: string
  description?: string
  ownerUserId?: number | null
  subdirectory?: string | null
  localPath?: string | null
  allowInitScript?: boolean
  initSh?: string | null
  workdirCacheJson?: string | null
}
