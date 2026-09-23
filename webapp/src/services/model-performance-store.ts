import { create } from 'zustand'
import type {
  PerformanceDays,
  PerformanceRecord,
  PerformanceSummary,
} from '@/lib/sdk/modules/model-performance'
import { getClient } from '@/services/agent-client'

export type PerformanceView = 'speed' | 'traffic'

interface ModelPerformanceState {
  computerId: number
  days: PerformanceDays
  view: PerformanceView
  summary: PerformanceSummary | null
  /** 问题请求：按影响排序，前 5 条。 */
  problems: PerformanceRecord[]
  /** 全部请求（含非模型），默认全显示。 */
  records: PerformanceRecord[]
  recordsTotal: number
  selected: PerformanceRecord | null
  loading: boolean
  error: string | null
  selectComputer: (computerId: number) => void
  setDays: (days: PerformanceDays) => void
  setView: (view: PerformanceView) => void
  openRecord: (record: PerformanceRecord) => void
  closeRecord: () => void
  refresh: (days?: PerformanceDays) => Promise<void>
  reset: () => void
}

const initialState = {
  computerId: 0,
  days: 1 as PerformanceDays,
  view: 'speed' as PerformanceView,
  summary: null as PerformanceSummary | null,
  problems: [] as PerformanceRecord[],
  records: [] as PerformanceRecord[],
  recordsTotal: 0,
  selected: null as PerformanceRecord | null,
  loading: false,
  error: null as string | null,
}

export const useModelPerformanceStore = create<ModelPerformanceState>()((set, get) => {
  let latestRequestId = 0
  return {
    ...initialState,
    selectComputer: (computerId) => {
      if (get().computerId === computerId) return
      latestRequestId += 1
      set({
        computerId,
        summary: null,
        problems: [],
        records: [],
        recordsTotal: 0,
        selected: null,
        loading: false,
        error: null,
      })
    },
    setDays: (days) => set({ days, error: null }),
    setView: (view) => set({ view }),
    openRecord: (record) => set({ selected: record }),
    closeRecord: () => set({ selected: null }),
    refresh: async (days) => {
      const requestId = ++latestRequestId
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
        const [summary, problems, records] = await Promise.all([
          client.modelPerformance.summary({ computerId, since, until, bucket }),
          client.modelPerformance.list({
            computerId,
            since,
            until,
            order: 'impact',
            limit: 5,
          }),
          client.modelPerformance.list({
            computerId,
            since,
            until,
            order: 'recent',
            limit: 100,
          }),
        ])
        if (get().computerId !== computerId || requestId !== latestRequestId) return
        set({
          summary,
          problems: problems.items,
          records: records.items,
          recordsTotal: records.total,
          days: targetDays,
          loading: false,
        })
      } catch (error) {
        if (get().computerId !== computerId || requestId !== latestRequestId) return
        set({
          loading: false,
          error: error instanceof Error ? error.message : '读取模型性能失败',
        })
      }
    },
    reset: () => {
      latestRequestId += 1
      set(initialState)
    },
  }
})
