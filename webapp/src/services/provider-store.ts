/**
 * Model Provider Store — API-backed 内存缓存
 *
 * Provider 数据存储在 Server，本 store 作为前端缓存。
 * 通过 SDK client.modelProvider.* 读写，启动时调用 fetchProviders() 同步。
 */
import { create } from 'zustand'
import type { ProviderResponse } from '@/lib/schemas/provider-api.js'
import { getClient } from '@/services/agent-client.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  id: number
  name: string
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
  fetchProviders: (options?: { throwOnError?: boolean }) => Promise<void>
  addProvider: (data: {
    name: string
    env?: Record<string, string>
    order?: number | null
  }) => Promise<ProviderConfig>
  updateProvider: (
    id: number,
    updates: { name?: string; env: Record<string, string>; order?: number | null },
  ) => Promise<void>
  removeProvider: (id: number) => Promise<void>
  getProvider: (id: number) => ProviderConfig | undefined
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
    name: api.name,
    env: api.env,
    order: api.order,
    createdAt: api.createdAt,
    updatedAt: api.updatedAt,
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useProviderStore = create<ProviderStore>()((set, get) => ({
  providers: [],
  loading: false,
  error: null,

  fetchProviders: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    set({ loading: true, error: null })
    try {
      const list = await client.modelProvider.list()
      set({ providers: list.map((api) => fromApi(api)), loading: false })
    } catch (e) {
      set({
        loading: false,
        error: e instanceof Error ? e.message : '加载模型列表失败',
      })
      if (options?.throwOnError) throw e
    }
  },

  addProvider: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const provider = await client.modelProvider.create({
      name: data.name,
      env: data.env,
      order: data.order,
    })
    const config = fromApi(provider)
    set((state) => ({ providers: [...state.providers, config] }))
    return config
  },

  updateProvider: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const result = await client.modelProvider.update({
      id,
      name: updates.name,
      env: updates.env,
      order: updates.order,
    })
    const config = fromApi(result)
    set((state) => ({
      providers: state.providers.map((p) => (p.id === id ? config : p)),
    }))
  },

  removeProvider: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    await client.modelProvider.delete({ id })
    set((state) => ({ providers: state.providers.filter((p) => p.id !== id) }))
  },

  getProvider: (id) => {
    return get().providers.find((p) => p.id === id)
  },

  clearError: () => set({ error: null }),
}))
