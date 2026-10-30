/**
 * Repo 类型 — 任务驱动 APP 的 Repo RPC API
 */

export type RepoType = 'git' | 'builtin_gitea' | 'local_path' | 'empty'

/** git 语义：外部 Git / 内置 Git；与 daemon 的 isGitLike 同义。 */
export function isGitLike(repoType: RepoType): boolean {
  return repoType === 'git' || repoType === 'builtin_gitea'
}

interface RepoBase {
  id: number
  teamId: number
  teamName?: string | null
  name: string
  repoType: RepoType
  computerId: number | null
  gitUrl: string | null
  branch: string
  /** Gitea 仓库真实名；null = 还没同步出仓库 */
  giteaRepoName?: string | null
  /** 最近一次 Gitea 同步失败（脱敏）；null = 无失败 */
  giteaSyncError?: string | null
  description: string | null
  subdirectory: string | null
  localPath: string | null
  allowInitScript: boolean
  /** 成员级能力：记忆等日常协作 */
  canManage: boolean
  /** 团队 owner/超管：改配置/删除/改归属 */
  canGovern: boolean
  /** 全局置顶；null = 未置顶 */
  pinnedAt: number | null
  /** 归档时间；null = 使用中。归档后不能新建任务，列表排在最后 */
  archivedAt: number | null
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

/** repo/update 在改归属时额外返回的迁移影响计数。 */
export interface RepoUpdateResponse extends RepoResponse {
  /** 随库迁移的任务数（含已关闭）。 */
  movedTaskCount: number
  /** 迁移时该库运行中的会话数。 */
  activeSessionCount: number
  /** 已分配智能体中，负责人不在目标团队的人数（按人去重）。 */
  detachedAgentCount: number
}

export interface CreateRepoResult extends RepoResponse {
  /** 本次创建时还没登录 Gitea 的成员（本地 users.id）。 */
  giteaPendingUserIds?: number[]
}

export interface UpdateRepoResult extends RepoUpdateResponse {
  /** 本次同步触发时还没登录 Gitea 的成员（本地 users.id）。 */
  giteaPendingUserIds?: number[]
}

export interface SetRepoArchivedParams {
  id: number
  archived: boolean
}

export interface SetRepoArchivedResult {
  id: number
  archivedAt: number | null
  pinnedAt: number | null
}

export interface ProvisionRepoParams {
  id: number
  /** true 时只在按 id 查仓库 404 后清空映射并重建；默认 false。 */
  recreateMissing?: boolean
}

export interface ProvisionRepoResult extends RepoResponse {
  /** 本次同步的稳定错误码（成功为 null）；仅用于界面分支，不落库。 */
  giteaErrorCode: string | null
  giteaPendingUserIds: number[]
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

/** 单条代码同步目标的状态；failed 先于 pending（有 last_error 就是失败）。 */
export type RepoPushMirrorStatus = 'pending' | 'ok' | 'failed'

export interface RepoPushMirrorError {
  code: string
  message: string
  detail: string | null
}

/** 代码同步目标；配置与状态以代码库服务器为真源，每次读取。 */
export interface RepoPushMirror {
  remoteName: string
  url: string
  intervalSeconds: number
  syncOnCommit: boolean
  status: RepoPushMirrorStatus
  lastAttemptAt: number | null
  error: RepoPushMirrorError | null
}

/** 代码同步页签的整体视图；repoMissing/archived 是仓库级状态。 */
export interface RepoPushMirrorView {
  repoMissing: boolean
  archived: boolean
  syncing: boolean
  /** 当前同步结束后自动再跑一次（同步中添加目标 / 重复点同步）。 */
  syncPending: boolean
  mirrors: RepoPushMirror[]
}

export interface RepoPushMirrorAddParams {
  repoId: number
  url: string
  username: string
  token: string
}

export interface RepoPushMirrorDeleteParams {
  repoId: number
  remoteName: string
}

/** 只触发后台同步，不等执行完成。 */
export interface RepoPushMirrorSyncResult {
  started: boolean
  queued: boolean
}
