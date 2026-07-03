/**
 * Model Provider Store — API-backed 内存缓存
 *
 * Provider 数据存储在 daemon SQLite，本 store 作为前端缓存。
 * 通过 SDK client.modelProvider.* 读写，启动时调用 fetchProviders() 同步。
 */
import { create } from 'zustand'
import type { ProviderResponse } from '@/lib/schemas/provider-rest.js'
import { getClient } from '@/services/agent-client.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  id: string
  env: Record<string, string>
  order: number | null
  createdAt: number
  updatedAt: number
}

interface ProviderState {
  providers: ProviderConfig[]
  loading: boolean
  error: string | null
}

interface ProviderActions {
  fetchProviders: () => Promise<void>
  addProvider: (data: {
    id: string
    env?: Record<string, string>
    order?: number | null
  }) => Promise<ProviderConfig>
  updateProvider: (id: string, env: Record<string, string>, order?: number | null) => Promise<void>
  removeProvider: (id: string) => Promise<void>
  syncProviders: () => Promise<{ synced: number; updated: number; total: number }>
  getProvider: (id: string) => ProviderConfig | undefined
  clearError: () => void
}

type ProviderStore = ProviderState & ProviderActions

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

/** 将 API 响应映射为 ProviderConfig */
function fromApi(api: ProviderResponse): ProviderConfig {
  return {
    id: api.id,
    env: api.env,
    order: api.order,
    createdAt: api.created_at,
    updatedAt: api.updated_at,
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useProviderStore = create<ProviderStore>()((set, get) => ({
  providers: [],
  loading: false,
  error: null,

  fetchProviders: async () => {
    const client = getClient()
    if (!client) return
    set({ loading: true, error: null })
    try {
      const list = await client.modelProvider.list()
      set({ providers: list.map((api) => fromApi(api)), loading: false })
    } catch (e) {
      set({
        loading: false,
        error: e instanceof Error ? e.message : '加载模型列表失败',
      })
    }
  },

  addProvider: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const provider = await client.modelProvider.create({
      id: data.id,
      env: data.env,
      order: data.order,
    })
    const config = fromApi(provider)
    set((state) => ({ providers: [...state.providers, config] }))
    return config
  },

  updateProvider: async (id, env, order) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const result = await client.modelProvider.update({ id, env, order })
    const config = fromApi(result)
    set((state) => ({
      providers: state.providers.map((p) => (p.id === id ? config : p)),
    }))
  },

  removeProvider: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    await client.modelProvider.delete({ id })
    set((state) => ({ providers: state.providers.filter((p) => p.id !== id) }))
  },

  syncProviders: async () => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const result = await client.modelProvider.sync()
    // sync 完成后刷新列表
    const list = await client.modelProvider.list()
    set({ providers: list.map((api) => fromApi(api)) })
    return result
  },

  getProvider: (id) => {
    return get().providers.find((p) => p.id === id)
  },

  clearError: () => set({ error: null }),
}))
