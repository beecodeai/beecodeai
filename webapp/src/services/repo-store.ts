/**
 * Repo Store — API-backed 内存缓存
 *
 * 代码库归属团队；列表顺序由服务端契约决定：置顶优先 → 名称 → id。
 */
import { create } from 'zustand'
import { sortReposByPinned } from '@/lib/repo-source.js'
import type {
  ProvisionRepoResult,
  RepoListResponse,
  RepoResponse,
  RepoType,
  UpdateRepoResult,
} from '@/lib/schemas/repos-api.js'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client.js'
import type { StoreRefreshOptions } from '@/services/store-refresh-options.js'

export interface RepoConfig {
  id: number
  teamId: number
  teamName: string | null
  name: string
  repoType: RepoType
  computerId: number | null
  gitUrl: string | null
  branch: string
  giteaRepoName?: string | null
  giteaSyncError?: string | null
  description: string | null
  subdirectory: string | null
  localPath: string | null
  allowInitScript: boolean
  initSh: string | null
  workdirCacheJson: string | null
  initSource: 'repo_file' | 'database'
  workdirCacheSource: 'repo_file' | 'database'
  pinnedAt: number | null
  /** 归档时间；null = 使用中。 */
  archivedAt: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

interface RepoState {
  repos: RepoConfig[]
  loading: boolean
  /** 是否完成过至少一次拉取（成功或失败都算）；用于区分「首屏还没数据」和「后台刷新」。 */
  loaded: boolean
  error: string | null
}

interface RepoActions {
  fetchRepos: (options?: StoreRefreshOptions) => Promise<void>
  addRepo: (data: {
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
  }) => Promise<RepoConfig>
  updateRepo: (
    id: number,
    updates: {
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
    },
  ) => Promise<UpdateRepoResult>
  provisionRepo: (
    id: number,
    options?: { recreateMissing?: boolean },
  ) => Promise<ProvisionRepoResult>
  fetchRepo: (id: number, options?: StoreRefreshOptions) => Promise<RepoConfig | undefined>
  /** 全局事件驱动的刷新：取不到该库（已删除）时从本机 store 移除。 */
  refreshRepo: (id: number) => Promise<void>
  /** 全局置顶（团队共享，立即更新内存；返回最新 pinnedAt）。 */
  setPinned: (id: number, pinned: boolean) => Promise<number | null>
  /** 归档 / 恢复（团队治理动作；归档同时清空置顶）。 */
  setArchived: (id: number, archived: boolean) => Promise<number | null>
  removeRepo: (id: number) => Promise<void>
  getRepo: (id: number) => RepoConfig | undefined
  clearError: () => void
}

/**
 * 服务端契约同款排序：未归档在前 → 置顶时间倒序 → 名称大小写不敏感 → id。
 * 委托 lib/repo-source 的单一实现，避免列表页与 store 两套排序漂移。
 */
export function sortRepos(repos: RepoConfig[]): RepoConfig[] {
  return sortReposByPinned(repos)
}

function fromApi(r: RepoResponse | RepoListResponse): RepoConfig {
  const detail = 'initSh' in r
  return {
    id: r.id,
    teamId: r.teamId,
    teamName: r.teamName ?? null,
    name: r.name,
    repoType: r.repoType as RepoType,
    computerId: r.computerId,
    gitUrl: r.gitUrl,
    branch: r.branch,
    giteaRepoName: r.giteaRepoName ?? null,
    giteaSyncError: r.giteaSyncError ?? null,
    description: r.description,
    subdirectory: r.subdirectory,
    localPath: r.localPath,
    allowInitScript: r.allowInitScript,
    initSh: detail ? r.initSh : null,
    workdirCacheJson: detail ? r.workdirCacheJson : null,
    initSource: detail ? (r.initSh === null ? 'repo_file' : 'database') : r.initSource,
    workdirCacheSource: detail
      ? r.workdirCacheJson === null
        ? 'repo_file'
        : 'database'
      : r.workdirCacheSource,
    pinnedAt: typeof r.pinnedAt === 'number' ? r.pinnedAt : null,
    archivedAt: typeof r.archivedAt === 'number' ? r.archivedAt : null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    deletedAt: r.deletedAt ?? null,
  }
}

export const useRepoStore = create<RepoState & RepoActions>((set, get) => ({
  repos: [],
  loading: false,
  loaded: false,
  error: null,

  fetchRepos: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接服务器')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const list = await client.repo.list()
      if (options?.shouldCommit?.() !== false)
        set({ repos: sortRepos(list.map(fromApi)), loading: false, loaded: true })
    } catch (e: unknown) {
      if (options?.shouldCommit?.() !== false)
        set({ error: errorText(e), loading: false, loaded: true })
      if (options?.throwOnError) throw e
    }
  },

  addRepo: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await client.repo.create({
      teamId: data.teamId,
      name: data.name,
      repoType: data.repoType,
      computerId: data.computerId,
      gitUrl: data.gitUrl,
      branch: data.branch,
      description: data.description,
      subdirectory: data.subdirectory,
      localPath: data.localPath,
      allowInitScript: data.allowInitScript,
      initSh: data.initSh,
      workdirCacheJson: data.workdirCacheJson,
    })
    const config = fromApi(res)
    set((s) => ({ repos: sortRepos([...s.repos, config]) }))
    return config
  },

  updateRepo: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await client.repo.update({
      id,
      teamId: updates.teamId,
      computerId: updates.computerId,
      name: updates.name,
      gitUrl: updates.gitUrl,
      branch: updates.branch,
      description: updates.description,
      subdirectory: updates.subdirectory,
      localPath: updates.localPath,
      allowInitScript: updates.allowInitScript,
      initSh: updates.initSh,
      workdirCacheJson: updates.workdirCacheJson,
    })
    const mapped = fromApi(res)
    set((s) => ({ repos: sortRepos(s.repos.map((r) => (r.id === id ? mapped : r))) }))
    return res
  },

  provisionRepo: async (id, options) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await client.repo.provision({ id, recreateMissing: options?.recreateMissing })
    const mapped = fromApi(res)
    set((s) => ({ repos: sortRepos(s.repos.map((r) => (r.id === id ? mapped : r))) }))
    return res
  },

  fetchRepo: async (id, options) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const config = fromApi(await client.repo.get({ id }))
    if (options?.shouldCommit?.() !== false)
      set((s) => ({
        repos: sortRepos(
          s.repos.some((repo) => repo.id === id)
            ? s.repos.map((repo) => (repo.id === id ? config : repo))
            : [...s.repos, config],
        ),
      }))
    return config
  },

  refreshRepo: async (id) => {
    try {
      await get().fetchRepo(id)
    } catch (error) {
      // 软删=删除：repo/get 对已删库返回 ObjectNotFound，与列表刷新同口径，从本机移除。
      if (!isSdkError(error) || error.code !== 'ObjectNotFound') throw error
      set((s) => ({ repos: s.repos.filter((repo) => repo.id !== id) }))
    }
  },

  setPinned: async (id, pinned) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const result = await client.repo.setPinned({ id, pinned })
    set((s) => ({
      repos: sortRepos(
        s.repos.map((repo) => (repo.id === id ? { ...repo, pinnedAt: result.pinnedAt } : repo)),
      ),
    }))
    return result.pinnedAt
  },

  setArchived: async (id, archived) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const result = await client.repo.setArchived({ id, archived })
    set((s) => ({
      repos: sortRepos(
        s.repos.map((repo) =>
          repo.id === id
            ? { ...repo, archivedAt: result.archivedAt, pinnedAt: result.pinnedAt }
            : repo,
        ),
      ),
    }))
    return result.archivedAt
  },

  removeRepo: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    await client.repo.delete({ id })
    set((s) => ({ repos: s.repos.filter((r) => r.id !== id) }))
  },

  getRepo: (id) => get().repos.find((r) => r.id === id),

  clearError: () => set({ error: null }),
}))
