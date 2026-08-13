/**
 * Agent Store — API-backed 内存缓存
 *
 * Agent 数据由 Server 中心持有，本 store 作为前端缓存。
 * 通过 SDK client.agent.* 读写，启动时调用 fetchAgents() 同步。
 */
import { create } from 'zustand'
import type { AgentResponse } from '@/lib/schemas/agents-rest.js'
import { SdkError } from '@/lib/sdk/errors.js'
import { getClient } from '@/services/agent-client.js'
import { getProviderModel } from '@/services/provider-manager.js'
import type { ProviderConfig } from '@/services/provider-store.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface AgentConfig {
  id: string
  computerId: string
  displayName: string
  providerId: string
  builtinModel: string
  description: string
  runtimeType: string
  message_delivery_script: string | null
  order: number | null
  createdAt: number
  updatedAt: number
}

interface AgentState {
  agents: AgentConfig[]
  loading: boolean
  error: string | null
}

interface AgentActions {
  fetchAgents: () => Promise<void>
  addAgent: (data: {
    id: string
    computerId: string
    providerId?: string
    builtinModel?: string
    description?: string
    runtimeType?: string
    message_delivery_script?: string | null
    order?: number | null
  }) => Promise<AgentConfig>
  copyAgent: (sourceAgentId: string, id: string, computerId: string) => Promise<AgentConfig>
  updateAgent: (
    id: string,
    updates: {
      providerId?: string
      builtinModel?: string
      description?: string
      message_delivery_script?: string
      order?: number | null
    },
  ) => Promise<void>
  removeAgent: (id: string) => Promise<void>
  getAgent: (id: string) => AgentConfig | undefined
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
    displayName: api.displayName,
    providerId: api.providerId ?? '',
    builtinModel: api.builtinModel ?? '',
    description: api.description,
    runtimeType: api.runtimeType,
    message_delivery_script: api.message_delivery_script,
    order: api.order,
    createdAt: api.createdAt,
    updatedAt: api.updatedAt,
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useAgentStore = create<AgentStore>()((set, get) => ({
  agents: [],
  loading: false,
  error: null,

  fetchAgents: async () => {
    const client = getClient()
    if (!client) return
    set({ loading: true, error: null })
    try {
      const list = await client.agent.list()
      set({ agents: list.map((api) => fromApi(api)), loading: false })
    } catch (e) {
      set({
        loading: false,
        error: e instanceof SdkError ? e.message : '加载 Agent 列表失败',
      })
    }
  },

  addAgent: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const agent = await client.agent.create({
      id: data.id,
      computerId: data.computerId,
      providerId: data.providerId,
      builtinModel: data.builtinModel,
      description: data.description,
      runtimeType: data.runtimeType,
      message_delivery_script: data.message_delivery_script,
      order: data.order,
    })
    const config = fromApi(agent)
    set((state) => ({ agents: [...state.agents, config] }))
    return config
  },

  copyAgent: async (sourceAgentId, id, computerId) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const config = fromApi(
      await client.agent.copy({ sourceAgentId: sourceAgentId, id, computerId: computerId }),
    )
    set((state) => ({ agents: [...state.agents, config] }))
    return config
  },

  updateAgent: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const result = await client.agent.update({
      id,
      providerId: updates.providerId,
      builtinModel: updates.builtinModel,
      description: updates.description,
      message_delivery_script: updates.message_delivery_script,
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
  runtimeInfos?: Array<{ type: string; supportsBuiltinModels: boolean }>,
): string {
  if (isExternalAgent(agent)) return '外部 Agent'
  const isBuiltinRuntime =
    runtimeInfos?.find((r) => r.type === agent.runtimeType)?.supportsBuiltinModels ?? false
  // 内置模型路径：providerId 为空 + runtime 支持内置模型
  if (!agent.providerId && isBuiltinRuntime) {
    return agent.builtinModel ? `内置模型 · ${agent.builtinModel}` : '内置模型 · 默认'
  }
  // 自配模型路径
  if (!agent.providerId) return '模型未配置'
  if (!providers) return '未连接'
  const model = getProviderModel(agent.providerId, providers)
  return model ? '可用' : '模型不可用'
}

export function isExternalAgent(
  agent: Pick<AgentConfig, 'runtimeType'> | null | undefined,
): boolean {
  return agent?.runtimeType === 'external'
}
