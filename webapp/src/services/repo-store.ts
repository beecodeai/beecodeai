/**
 * Repo Store — API-backed 内存缓存
 *
 * Repo 数据存储在 daemon SQLite，本 store 作为前端缓存。
 * 通过 SDK client.repo.* 读写，启动时调用 fetchRepos() 同步。
 */
import { create } from 'zustand'
import type { RepoResponse, RepoType } from '@/lib/schemas/repos-rest.js'
import { getClient } from '@/services/agent-client.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface RepoConfig {
  id: string
  repoType: RepoType
  gitUrl: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  localPath: string | null
  allowInitScript: boolean
  /** 关联的数据源 ID 列表（无需在任务中 @ 即默认可用） */
  dataSourceIds: string[]
  createdAt: number
  updatedAt: number
}

interface RepoState {
  repos: RepoConfig[]
  loading: boolean
  error: string | null
}

interface RepoActions {
  fetchRepos: () => Promise<void>
  addRepo: (data: {
    id: string
    repoType?: RepoType
    gitUrl?: string
    branch?: string
    description?: string
    subdirectory?: string | null
    localPath?: string | null
    allowInitScript?: boolean
    dataSourceIds?: string[]
  }) => Promise<RepoConfig>
  updateRepo: (
    id: string,
    updates: {
      repoType?: RepoType
      gitUrl?: string
      branch?: string
      description?: string
      subdirectory?: string | null
      localPath?: string | null
      allowInitScript?: boolean
      dataSourceIds?: string[]
    },
  ) => Promise<void>
  removeRepo: (id: string) => Promise<void>
  getRepo: (id: string) => RepoConfig | undefined
  clearError: () => void
}

export type RepoStore = RepoState & RepoActions

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

function fromApi(r: RepoResponse): RepoConfig {
  return {
    id: r.id,
    repoType: r.repo_type as RepoType,
    gitUrl: r.git_url,
    branch: r.branch,
    description: r.description,
    subdirectory: r.subdirectory,
    localPath: r.local_path,
    allowInitScript: r.allow_init_script,
    dataSourceIds: r.data_source_ids ?? [],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

// ---------------------------------------------------------------------------
// Store 实现
// ---------------------------------------------------------------------------

export const useRepoStore = create<RepoState & RepoActions>((set, get) => ({
  repos: [],
  loading: false,
  error: null,

  fetchRepos: async () => {
    const client = getClient()
    if (!client) return
    set({ loading: true, error: null })
    try {
      const list = await client.repo.list()
      set({ repos: list.map(fromApi), loading: false })
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : '加载失败'
      set({ error: message, loading: false })
    }
  },

  addRepo: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.repo.create({
      id: data.id,
      repo_type: data.repoType,
      git_url: data.gitUrl,
      branch: data.branch,
      description: data.description,
      subdirectory: data.subdirectory,
      local_path: data.localPath,
      allow_init_script: data.allowInitScript,
      data_source_ids: data.dataSourceIds,
    })
    const config = fromApi(res)
    set((s) => ({ repos: [...s.repos, config] }))
    return config
  },

  updateRepo: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const res = await client.repo.update({
      id,
      repo_type: updates.repoType,
      git_url: updates.gitUrl,
      branch: updates.branch,
      description: updates.description,
      subdirectory: updates.subdirectory,
      local_path: updates.localPath,
      allow_init_script: updates.allowInitScript,
      data_source_ids: updates.dataSourceIds,
    })
    const config = fromApi(res)
    set((s) => ({
      repos: s.repos.map((r) => (r.id === id ? config : r)),
    }))
  },

  removeRepo: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    await client.repo.delete({ id })
    set((s) => ({ repos: s.repos.filter((r) => r.id !== id) }))
  },

  getRepo: (id) => get().repos.find((r) => r.id === id),

  clearError: () => set({ error: null }),
}))
