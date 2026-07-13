/**
 * Stage Store — API-backed 内存缓存
 *
 * Stage 数据存储在 daemon SQLite，本 store 作为前端缓存。
 * 通过 SDK client.stage.* 读写，启动时调用 fetchStages() 同步。
 */
import { create } from 'zustand'
import type { StageResponse } from '@/lib/schemas/stage-rest.js'
import { getClient } from '@/services/agent-client.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface StageConfig {
  id: string
  autoComment: string | null
  mentionedAgentIds: string[]
  bossOnly: boolean
  createdAt: number
  updatedAt: number
}

interface StageState {
  stages: StageConfig[]
  loading: boolean
  error: string | null
}

interface StageActions {
  fetchStages: () => Promise<void>
  addStage: (data: {
    id: string
    autoComment?: string
    mentionedAgentIds?: string[]
    bossOnly?: boolean
  }) => Promise<StageConfig>
  updateStage: (
    id: string,
    updates: {
      autoComment?: string
      mentionedAgentIds?: string[]
      bossOnly?: boolean
    },
  ) => Promise<void>
  removeStage: (id: string) => Promise<void>
  getStage: (id: string) => StageConfig | undefined
  clearError: () => void
}

type StageStore = StageState & StageActions

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

/** 将 API 响应映射为 StageConfig */
function fromApi(api: StageResponse): StageConfig {
  return {
    id: api.id,
    autoComment: api.auto_comment,
    mentionedAgentIds: api.mentioned_agent_ids ?? [],
    bossOnly: api.boss_only,
    createdAt: api.created_at,
    updatedAt: api.updated_at,
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useStageStore = create<StageStore>()((set, get) => ({
  stages: [],
  loading: false,
  error: null,

  fetchStages: async () => {
    const client = getClient()
    if (!client) return
    set({ loading: true, error: null })
    try {
      const list = await client.stage.list()
      set({ stages: list.map((api) => fromApi(api)), loading: false })
    } catch (e) {
      set({
        loading: false,
        error: e instanceof Error ? e.message : '加载阶段列表失败',
      })
    }
  },

  addStage: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const stage = await client.stage.create({
      id: data.id,
      auto_comment: data.autoComment,
      mentioned_agent_ids: data.mentionedAgentIds,
      boss_only: data.bossOnly,
    })
    const config = fromApi(stage)
    set((state) => ({ stages: [...state.stages, config] }))
    return config
  },

  updateStage: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    const result = await client.stage.update({
      id,
      auto_comment: updates.autoComment,
      mentioned_agent_ids: updates.mentionedAgentIds,
      boss_only: updates.bossOnly,
    })
    const config = fromApi(result)
    set((state) => ({
      stages: state.stages.map((s) => (s.id === id ? config : s)),
    }))
  },

  removeStage: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接 daemon')
    await client.stage.delete({ id })
    set((state) => ({ stages: state.stages.filter((s) => s.id !== id) }))
  },

  getStage: (id) => {
    return get().stages.find((s) => s.id === id)
  },

  clearError: () => set({ error: null }),
}))
