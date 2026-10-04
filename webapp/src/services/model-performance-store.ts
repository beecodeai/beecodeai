import { create } from 'zustand'
import { errorText } from '@/lib/sdk'
import type {
  PerformanceDays,
  PerformanceRecord,
  PerformanceSummary,
} from '@/lib/sdk/modules/model-performance'
import { getClient } from '@/services/agent-client'

export type PerformanceView = 'speed' | 'traffic'

/** 请求列表固定展示条数；它是抽查样本，不提供「加载更多」。 */
export const REQUEST_PAGE_SIZE = 20

interface ModelPerformanceState {
  computerId: number
  days: PerformanceDays
  view: PerformanceView
  /** 只看问题（服务端 outcome <> 'completed'，含客户端中断）；默认关。 */
  problemOnly: boolean
  /** 是否只保留模型调用（服务端过滤）；默认只看模型。 */
  modelOnly: boolean
  summary: PerformanceSummary | null
  /** 请求列表：固定最近 20 条（只看问题时按影响排序）。 */
  records: PerformanceRecord[]
  recordsTotal: number
  selected: PerformanceRecord | null
  loading: boolean
  error: string | null
  selectComputer: (computerId: number) => void
  setDays: (days: PerformanceDays) => void
  setView: (view: PerformanceView) => void
  setProblemOnly: (problemOnly: boolean) => void
  setModelOnly: (modelOnly: boolean) => void
  openRecord: (record: PerformanceRecord) => void
  closeRecord: () => void
  refresh: (days?: PerformanceDays) => Promise<void>
  reset: () => void
}

const initialState = {
  computerId: 0,
  days: 1 as PerformanceDays,
  view: 'speed' as PerformanceView,
  problemOnly: false,
  modelOnly: true,
  summary: null as PerformanceSummary | null,
  records: [] as PerformanceRecord[],
  recordsTotal: 0,
  selected: null as PerformanceRecord | null,
  loading: false,
  error: null as string | null,
}

export const useModelPerformanceStore = create<ModelPerformanceState>()((set, get) => {
  // 查询上下文代次：电脑/时间窗/筛选变化或整页刷新时推进，用于丢弃过期响应。
  let generation = 0
  let latestRefreshId = 0
  return {
    ...initialState,
    selectComputer: (computerId) => {
      if (get().computerId === computerId) return
      generation += 1
      set({
        computerId,
        summary: null,
        records: [],
        recordsTotal: 0,
        selected: null,
        loading: false,
        error: null,
      })
    },
    setDays: (days) => {
      if (get().days === days) return
      generation += 1
      set({ days, error: null })
    },
    setView: (view) => set({ view }),
    setProblemOnly: (problemOnly) => {
      if (get().problemOnly === problemOnly) return
      generation += 1
      set({ problemOnly, records: [], recordsTotal: 0, selected: null })
      void get().refresh()
    },
    setModelOnly: (modelOnly) => {
      if (get().modelOnly === modelOnly) return
      generation += 1
      set({ modelOnly, records: [], recordsTotal: 0, selected: null })
      void get().refresh()
    },
    openRecord: (record) => set({ selected: record }),
    closeRecord: () => set({ selected: null }),
    refresh: async (days) => {
      const requestId = ++latestRefreshId
      generation += 1
      const gen = generation
      const computerId = get().computerId
      const targetDays = days ?? get().days
      const { modelOnly, problemOnly } = get()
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
        // 只看问题时按影响排序（最该看的先出现），否则按最近时间。
        const order = problemOnly ? 'impact' : 'recent'
        const [summary, records] = await Promise.all([
          client.modelPerformance.summary({ computerId, since, until, bucket }),
          client.modelPerformance.list({
            computerId,
            since,
            until,
            order,
            limit: REQUEST_PAGE_SIZE,
            offset: 0,
            modelOnly,
            problemOnly,
          }),
        ])
        if (gen !== generation || requestId !== latestRefreshId) return
        set({
          summary,
          records: records.items,
          recordsTotal: records.total,
          days: targetDays,
          loading: false,
        })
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
