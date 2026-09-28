/**
 * Repo Store — API-backed 内存缓存
 *
 * Repo 数据由 Server 中心持有，本 store 作为前端缓存。
 * 通过 SDK client.repo.* 读写，启动时调用 fetchRepos() 同步。
 */
import { create } from 'zustand'
import type {
  RepoAgent,
  RepoListResponse,
  RepoMember,
  RepoResponse,
  RepoType,
  RepoVisibility,
} from '@/lib/schemas/repos-api.js'
import { getClient } from '@/services/agent-client.js'
import type { StoreRefreshOptions } from '@/services/store-refresh-options.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface RepoConfig {
  id: number
  name: string
  repoType: RepoType
  computerId: number | null
  gitUrl: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  localPath: string | null
  allowInitScript: boolean
  initSh: string | null
  workdirCacheJson: string | null
  initSource: 'repo_file' | 'database'
  workdirCacheSource: 'repo_file' | 'database'
  /** 该代码库的、任务启动时自动带上的凭证 ID（由归属 + 开关反投影） */
  credentialIds: number[]
  /** 当前用户是否可管理该代码库（负责人/成员/超管） */
  canManage: boolean
  /** 代码库可见性：internal=团队可见；private=仅成员 */
  visibility: RepoVisibility
  /** 当前用户是否可治理该代码库（负责人/超管）；用于显示「更改」入口 */
  canGovern: boolean
  /** 当前用户是否置顶；null = 未置顶（仅 repo/list、repo/get 带） */
  pinnedAt: number | null
  /** 代码库的智能体（仅 repo/get 详情带；list 为空数组） */
  agents: RepoAgent[]
  /** 代码库的用户成员（仅 repo/get 详情带；list 为空数组） */
  members: RepoMember[]
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

interface RepoState {
  repos: RepoConfig[]
  historicalRepos: Record<number, RepoConfig>
  loading: boolean
  error: string | null
}

interface RepoActions {
  fetchRepos: (options?: StoreRefreshOptions) => Promise<void>
  addRepo: (data: {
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
      computerId?: number | null
      name?: string
      gitUrl?: string
      branch?: string
      description?: string
      subdirectory?: string | null
      localPath?: string | null
      allowInitScript?: boolean
      initSh?: string | null
      workdirCacheJson?: string | null
    },
  ) => Promise<void>
  fetchRepo: (id: number, options?: StoreRefreshOptions) => Promise<RepoConfig | undefined>
  /** 置顶/取消置顶（per-user，立即更新内存，返回最新 pinnedAt）。 */
  setPinned: (id: number, pinned: boolean) => Promise<number | null>
  /** 改可见性（负责人/超管；立即更新内存并保留 per-user pinnedAt）。 */
  setVisibility: (id: number, visibility: RepoVisibility) => Promise<void>
  removeRepo: (id: number) => Promise<void>
  getRepo: (id: number) => RepoConfig | undefined
  clearError: () => void
}

export type RepoStore = RepoState & RepoActions

const repoNameCollator = new Intl.Collator(undefined, { sensitivity: 'base' })

/** 按名称稳定排序；比较相同时用 ID 保证结果与输入顺序无关。 */
export function sortReposByName(repos: RepoConfig[]): RepoConfig[] {
  return [...repos].sort((a, b) => repoNameCollator.compare(a.name, b.name) || a.id - b.id)
}

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

function fromApi(r: RepoResponse | RepoListResponse): RepoConfig {
  const detail = 'initSh' in r
  return {
    id: r.id,
    name: r.name,
    repoType: r.repoType as RepoType,
    computerId: r.computerId,
    gitUrl: r.gitUrl,
    branch: r.branch,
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
    credentialIds: r.credentialIds ?? [],
    canManage: r.canManage === true,
    visibility: r.visibility === 'private' ? 'private' : 'internal',
    canGovern: r.canGovern === true,
    pinnedAt: typeof r.pinnedAt === 'number' ? r.pinnedAt : null,
    agents: Array.isArray((r as RepoResponse).agents) ? (r as RepoResponse).agents : [],
    members: Array.isArray((r as RepoResponse).members) ? (r as RepoResponse).members : [],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    deletedAt: r.deletedAt ?? null,
  }
}

// ---------------------------------------------------------------------------
// Store 实现
// ---------------------------------------------------------------------------

export const useRepoStore = create<RepoState & RepoActions>((set, get) => ({
  repos: [],
  historicalRepos: {},
  loading: false,
  error: null,

  fetchRepos: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const list = await client.repo.list()
      if (options?.shouldCommit?.() !== false) {
        const existing = get()
        set({
          repos: sortReposByName(
            list.map((item) => {
              const mapped = fromApi(item)
              const loaded = existing.getRepo(mapped.id)
              // 列表行不带 agents/members；保留已从 repo/get 加载的详情，避免整表替换清空。
              return loaded && (loaded.agents.length > 0 || loaded.members.length > 0)
                ? { ...mapped, agents: loaded.agents, members: loaded.members }
                : mapped
            }),
          ),
          loading: false,
        })
      }
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : '加载失败'
      if (options?.shouldCommit?.() !== false) set({ error: message, loading: false })
      if (options?.throwOnError) throw e
    }
  },

  addRepo: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await client.repo.create({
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
    set((s) => ({ repos: sortReposByName([...s.repos, config]) }))
    return config
  },

  updateRepo: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await client.repo.update({
      id,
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
    set((s) => ({
      // repo/update 不返回 per-user pinnedAt，保留 store 中的当前值
      repos: sortReposByName(
        s.repos.map((r) => (r.id === id ? { ...mapped, pinnedAt: r.pinnedAt } : r)),
      ),
    }))
  },

  fetchRepo: async (id, options) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const config = fromApi(await client.repo.get({ id }))
    if (options?.shouldCommit?.() !== false)
      set((s) =>
        config.deletedAt === null
          ? {
              repos: sortReposByName(
                s.repos.some((repo) => repo.id === id)
                  ? s.repos.map((repo) => (repo.id === id ? config : repo))
                  : [...s.repos, config],
              ),
            }
          : { historicalRepos: { ...s.historicalRepos, [id]: config } },
      )
    return config
  },

  setPinned: async (id, pinned) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const result = await client.repo.setPinned({ id, pinned })
    set((s) => ({
      repos: s.repos.map((repo) =>
        repo.id === id ? { ...repo, pinnedAt: result.pinnedAt } : repo,
      ),
    }))
    return result.pinnedAt
  },

  setVisibility: async (id, visibility) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await client.repo.setVisibility({ id, visibility })
    const mapped = fromApi(res)
    set((s) => ({
      // repo/setVisibility 不返回 per-user pinnedAt，保留 store 中的当前值
      repos: sortReposByName(
        s.repos.map((r) => (r.id === id ? { ...mapped, pinnedAt: r.pinnedAt } : r)),
      ),
    }))
  },

  removeRepo: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    await client.repo.delete({ id })
    set((s) => ({ repos: s.repos.filter((r) => r.id !== id) }))
  },

  getRepo: (id) => get().repos.find((r) => r.id === id) ?? get().historicalRepos[id],

  clearError: () => set({ error: null }),
}))
