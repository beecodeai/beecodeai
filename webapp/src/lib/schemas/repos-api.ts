/**
 * Repo 类型 — 任务驱动 APP 的 Repo RPC API
 */

export type RepoType = 'git' | 'local_path' | 'empty'

interface RepoBase {
  id: number
  teamId: number
  teamName?: string | null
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
  /** 成员级能力：凭证/记忆等日常协作 */
  canManage: boolean
  /** 团队 owner/超管：改配置/删除/改归属 */
  canGovern: boolean
  /** 全局置顶；null = 未置顶 */
  pinnedAt: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface RepoListResponse extends RepoBase {
  initSource: 'repo_file' | 'database'
  workdirCacheSource: 'repo_file' | 'database'
}

export interface RepoResponse extends RepoBase {
  initSh: string | null
  workdirCacheJson: string | null
}

export interface CreateRepoParams {
  teamId: number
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
  teamId?: number
  computerId?: number | null
  name?: string
  gitUrl?: string
  branch?: string | null
  description?: string | null
  subdirectory?: string | null
  localPath?: string | null
  allowInitScript?: boolean
  initSh?: string | null
  workdirCacheJson?: string | null
}
