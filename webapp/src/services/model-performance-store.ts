import { create } from 'zustand'
import { errorText } from '@/lib/sdk'
import type {
  PerformanceDays,
  PerformanceRecord,
  PerformanceSummary,
} from '@/lib/sdk/modules/model-performance'
import { getClient } from '@/services/agent-client'

interface ModelPerformanceState {
  computerId: number
  days: PerformanceDays
  summary: PerformanceSummary | null
  /** 请求详情抽屉当前展示的样本（概览/详情共用）。 */
  selected: PerformanceRecord | null
  loading: boolean
  error: string | null
  selectComputer: (computerId: number) => void
  setDays: (days: PerformanceDays) => void
  openRecord: (record: PerformanceRecord) => void
  closeRecord: () => void
  refresh: (days?: PerformanceDays) => Promise<void>
  reset: () => void
}

const initialState = {
  computerId: 0,
  days: 1 as PerformanceDays,
  summary: null as PerformanceSummary | null,
  selected: null as PerformanceRecord | null,
  loading: false,
  error: null as string | null,
}

export const useModelPerformanceStore = create<ModelPerformanceState>()((set, get) => {
  // 查询上下文代次：电脑/时间窗变化或整页刷新时推进，用于丢弃过期响应。
  let generation = 0
  let latestRefreshId = 0
  return {
    ...initialState,
    selectComputer: (computerId) => {
      if (get().computerId === computerId) return
      generation += 1
      set({ computerId, summary: null, selected: null, loading: false, error: null })
    },
    setDays: (days) => {
      if (get().days === days) return
      generation += 1
      set({ days, error: null })
    },
    openRecord: (record) => set({ selected: record }),
    closeRecord: () => set({ selected: null }),
    refresh: async (days) => {
      const requestId = ++latestRefreshId
      generation += 1
      const gen = generation
      const computerId = get().computerId
      const targetDays = days ?? get().days
      if (!computerId) {
        set({ error: '请选择电脑' })
        return
      }
      set({ loading: true, error: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const until = Date.now()
        const since = until - targetDays * 24 * 60 * 60 * 1000
        const bucket = targetDays === 1 ? 'hour' : 'day'
        const summary = await client.modelPerformance.summary({ computerId, since, until, bucket })
        if (gen !== generation || requestId !== latestRefreshId) return
        set({ summary, days: targetDays, loading: false })
      } catch (error) {
        if (gen !== generation || requestId !== latestRefreshId) return
        set({ loading: false, error: errorText(error) })
      }
    },
    reset: () => {
      generation += 1
      set(initialState)
    },
  }
})
