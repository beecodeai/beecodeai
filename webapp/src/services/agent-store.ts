/**
 * Agent Store — API-backed 内存缓存
 *
 * Agent 数据由 Server 中心持有，本 store 作为前端缓存。
 * 通过 SDK client.agent.* 读写，启动时调用 fetchAgents() 同步。
 */
import { create } from 'zustand'
import type { AgentOverviewResponse, AgentResponse } from '@/lib/schemas/agents-api.js'
import type { ModelApi } from '@/lib/schemas/provider-api.js'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client.js'
import type { ProviderConfig } from '@/services/provider-store.js'
import type { StoreRefreshOptions } from '@/services/store-refresh-options.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface AgentConfig {
  id: number
  computerId: number
  name: string
  providerId: number | null
  builtinModel: string
  modelId: string | null
  modelApi: ModelApi | null
  reasoningEffort: string | null
  toolsMode: AgentResponse['toolsMode']
  description: string
  runtimeType: string
  order: number | null
  createdAt: number
  updatedAt: number
  /** owner 账号状态；缺省视为 active（create/update 响应不带该字段）。 */
  ownerStatus?: 'active' | 'disabled'
  /** 模型展示信息；agent/list 返回，create/update 响应可能缺省。 */
  modelProviderName?: string | null
  modelKind?: 'provider' | 'builtin'
  modelName?: string | null
}

/** 列表页专用投影（agent/list { view: 'overview' }） */
export interface AgentOverview extends AgentConfig {
  computerName: string
  ownerUserId: number | null
  ownerDisplayName: string | null
  modelProviderName: string | null
  modelKind: 'provider' | 'builtin'
  modelName: string | null
  canManage: boolean
}

interface AgentState {
  agents: AgentConfig[]
  /** 候选投影（agent/list { availableOnly: true }）：只含 owner active 且 Computer 未删的 Agent。 */
  eligibleAgents: AgentConfig[]
  eligibleLoaded: boolean
  /** 是否已至少取回一次列表（成功或失败）；用于区分「未加载」与「确实没有 Agent」。 */
  loaded: boolean
  loading: boolean
  error: string | null
  overviews: AgentOverview[]
  overviewLoaded: boolean
  overviewLoading: boolean
  overviewError: string | null
}

interface AgentActions {
  fetchAgents: (options?: StoreRefreshOptions) => Promise<void>
  fetchEligibleAgents: (options?: StoreRefreshOptions) => Promise<void>
  fetchAgentOverviews: (options?: StoreRefreshOptions) => Promise<void>
  addAgent: (data: {
    name: string
    computerId: number
    providerId?: number | null
    builtinModel?: string
    modelId?: string | null
    modelApi?: ModelApi | null
    reasoningEffort?: string | null
    toolsMode?: AgentResponse['toolsMode']
    description?: string
    runtimeType?: string
    order?: number | null
  }) => Promise<AgentConfig>
  updateAgent: (
    id: number,
    updates: {
      name?: string
      providerId?: number | null
      builtinModel?: string
      modelId?: string | null
      modelApi?: ModelApi | null
      reasoningEffort?: string | null
      toolsMode?: AgentResponse['toolsMode']
      description?: string
      order?: number | null
    },
  ) => Promise<void>
  removeAgent: (id: number) => Promise<void>
  getAgent: (id: number) => AgentConfig | undefined
  clearError: () => void
}

type AgentStore = AgentState & AgentActions

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

/** 将 API 响应映射为 AgentConfig */
export function fromApi(api: AgentResponse): AgentConfig {
  return {
    id: api.id,
    computerId: api.computerId,
    name: api.name,
    providerId: api.providerId,
    builtinModel: api.builtinModel ?? '',
    modelId: api.modelId,
    modelApi: api.modelApi,
    reasoningEffort: api.reasoningEffort,
    toolsMode: api.toolsMode,
    description: api.description,
    runtimeType: api.runtimeType,
    order: api.order,
    createdAt: api.createdAt,
    updatedAt: api.updatedAt,
    ownerStatus: api.ownerStatus ?? 'active',
    modelProviderName: api.modelProviderName,
    modelKind: api.modelKind,
    modelName: api.modelName,
  }
}

/** 将列表页投影映射为 AgentOverview */
export function fromOverviewApi(api: AgentOverviewResponse): AgentOverview {
  return {
    ...fromApi(api),
    computerName: api.computerName,
    ownerUserId: api.ownerUserId,
    ownerDisplayName: api.ownerDisplayName,
    modelProviderName: api.modelProviderName,
    modelKind: api.modelKind,
    modelName: api.modelName,
    canManage: api.canManage,
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useAgentStore = create<AgentStore>()((set, get) => ({
  agents: [],
  eligibleAgents: [],
  eligibleLoaded: false,
  loaded: false,
  loading: false,
  error: null,
  overviews: [],
  overviewLoaded: false,
  overviewLoading: false,
  overviewError: null,

  fetchAgents: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const list = await client.agent.list()
      if (options?.shouldCommit?.() !== false)
        set({ agents: list.map((api) => fromApi(api)), loading: false, loaded: true })
    } catch (e) {
      if (options?.shouldCommit?.() !== false)
        set({
          loading: false,
          loaded: true,
          error: errorText(e),
        })
      if (options?.throwOnError) throw e
    }
  },

  fetchEligibleAgents: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    try {
      const list = await client.agent.list({ availableOnly: true })
      if (options?.shouldCommit?.() !== false)
        set({ eligibleAgents: list.map((api) => fromApi(api)), eligibleLoaded: true })
    } catch (e) {
      if (options?.shouldCommit?.() !== false) set({ eligibleLoaded: true, error: null })
      if (options?.throwOnError) throw e
    }
  },

  fetchAgentOverviews: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ overviewLoading: true, overviewError: null })
    try {
      const list = await client.agent.listOverview()
      if (options?.shouldCommit?.() !== false)
        set({
          overviews: list.map((api) => fromOverviewApi(api)),
          overviewLoading: false,
          overviewLoaded: true,
        })
    } catch (e) {
      if (options?.shouldCommit?.() !== false)
        set({
          overviewLoading: false,
          overviewLoaded: true,
          overviewError: errorText(e),
        })
      if (options?.throwOnError) throw e
    }
  },

  addAgent: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const agent = await client.agent.create({
      name: data.name,
      computerId: data.computerId,
      providerId: data.providerId,
      builtinModel: data.builtinModel,
      modelId: data.modelId,
      modelApi: data.modelApi,
      reasoningEffort: data.reasoningEffort,
      toolsMode: data.toolsMode,
      description: data.description,
      runtimeType: data.runtimeType,
      order: data.order,
    })
    const config = fromApi(agent)
    set((state) => ({ agents: [...state.agents, config] }))
    return config
  },

  updateAgent: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const result = await client.agent.update({
      id,
      name: updates.name,
      providerId: updates.providerId,
      builtinModel: updates.builtinModel,
      modelId: updates.modelId,
      modelApi: updates.modelApi,
      reasoningEffort: updates.reasoningEffort,
      toolsMode: updates.toolsMode,
      description: updates.description,
      order: updates.order,
    })
    const config = fromApi(result)
    set((state) => ({
      agents: state.agents.map((a) => (a.id === id ? config : a)),
    }))
  },

  removeAgent: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    await client.agent.delete({ id })
    set((state) => ({ agents: state.agents.filter((a) => a.id !== id) }))
  },

  getAgent: (id) => {
    return get().agents.find((a) => a.id === id)
  },

  clearError: () => set({ error: null }),
}))

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

/** 根据 providers 列表判断 Agent 状态文本 */
export function getAgentStatus(
  agent: AgentConfig,
  providers: ProviderConfig[] | null,
  runtimeInfos?: Array<{
    type: string
    supportsBuiltinModels: boolean
    registered?: boolean
    availability?: 'available' | 'unavailable'
    unavailableReason?: string
  }>,
): string {
  const runtimeInfo = runtimeInfos?.find((runtime) => runtime.type === agent.runtimeType)
  if (runtimeInfo?.availability === 'unavailable')
    return runtimeInfo.unavailableReason ?? '编程引擎不可用'
  if (runtimeInfo?.registered === false) return '编程引擎未注册'
  const isBuiltinRuntime = runtimeInfo?.supportsBuiltinModels ?? false
  // 内置模型路径：providerId 为空 + runtime 支持内置模型
  if (!agent.providerId && isBuiltinRuntime) {
    return agent.builtinModel ? `内置模型 · ${agent.builtinModel}` : '内置模型 · 默认'
  }
  // 自配模型路径
  if (!agent.providerId) return '模型未配置'
  if (!providers) return '未连接'
  const provider = providers.find((item) => item.id === agent.providerId)
  if (!provider)
    return `自配模型配置不可用 · Provider #${agent.providerId} · ${agent.modelId ?? '未指定模型 ID'}`
  return agent.modelId !== null && provider.models.some((model) => model.id === agent.modelId)
    ? '可用'
    : `自配模型配置不可用 · ${provider.name} · ${agent.modelId ?? '未指定模型 ID'}`
}
