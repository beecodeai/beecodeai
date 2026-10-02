/**
 * Model Provider Store — API-backed 内存缓存
 *
 * Provider 数据存储在 Server，本 store 作为前端缓存。
 * 通过 SDK client.modelProvider.* 读写，启动时调用 fetchProviders() 同步。
 */
import { create } from 'zustand'
import type {
  CreateProviderParams,
  ModelApi,
  ProviderDetailResponse,
  ProviderResponse,
  UpdateProviderParams,
} from '@/lib/schemas/provider-api.js'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client.js'
import type { StoreRefreshOptions } from '@/services/store-refresh-options.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  id: number
  name: string
  ownerUserId?: number
  ownerName?: string | null
  modelApis: ModelApi[]
  /** 该 Provider 是否经本机模型网关；旧 Server 缺省 false。 */
  localGatewayEnabled: boolean
  models: Array<{ id: string }>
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
  fetchProviders: (options?: StoreRefreshOptions) => Promise<void>
  addProvider: (data: {
    name: CreateProviderParams['name']
    apiKey: CreateProviderParams['apiKey']
    anthropicUrl?: CreateProviderParams['anthropicUrl']
    openaiUrl?: CreateProviderParams['openaiUrl']
    isSupportResponsesApi?: CreateProviderParams['isSupportResponsesApi']
    localGatewayEnabled?: CreateProviderParams['localGatewayEnabled']
    models: CreateProviderParams['models']
    order?: CreateProviderParams['order']
  }) => Promise<ProviderConfig>
  updateProvider: (
    id: number,
    updates: Omit<UpdateProviderParams, 'id'>,
  ) => Promise<ProviderDetailResponse>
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
    ownerUserId: api.ownerUserId,
    ownerName: api.ownerName ?? null,
    modelApis: api.modelApis,
    localGatewayEnabled: api.localGatewayEnabled ?? false,
    models: api.models,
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
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const list = await client.modelProvider.list()
      if (options?.shouldCommit?.() !== false)
        set({ providers: list.map((api) => fromApi(api)), loading: false })
    } catch (e) {
      if (options?.shouldCommit?.() !== false)
        set({
          loading: false,
          error: errorText(e),
        })
      if (options?.throwOnError) throw e
    }
  },

  addProvider: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const provider = await client.modelProvider.create({
      name: data.name,
      apiKey: data.apiKey,
      anthropicUrl: data.anthropicUrl,
      openaiUrl: data.openaiUrl,
      isSupportResponsesApi: data.isSupportResponsesApi,
      localGatewayEnabled: data.localGatewayEnabled,
      models: data.models,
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
      ...updates,
    })
    const config = fromApi(result)
    set((state) => ({
      providers: state.providers.map((p) => (p.id === id ? config : p)),
    }))
    return result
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
