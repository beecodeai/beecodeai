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
  RepoResponse,
  RepoType,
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
  /** 代码库的智能体（仅 repo/get 详情带；list 为空数组） */
  agents: RepoAgent[]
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
    agents: Array.isArray((r as RepoResponse).agents) ? (r as RepoResponse).agents : [],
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
              // 列表行不带 agents；保留已从 repo/get 加载的代码库智能体，避免整表替换把它们清空。
              return loaded && loaded.agents.length > 0
                ? { ...mapped, agents: loaded.agents }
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
    const config = fromApi(res)
    set((s) => ({
      repos: sortReposByName(s.repos.map((r) => (r.id === id ? config : r))),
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

  removeRepo: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    await client.repo.delete({ id })
    set((s) => ({ repos: s.repos.filter((r) => r.id !== id) }))
  },

  getRepo: (id) => get().repos.find((r) => r.id === id) ?? get().historicalRepos[id],

  clearError: () => set({ error: null }),
}))
