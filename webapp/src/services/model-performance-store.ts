import { create } from 'zustand'
import type {
  PerformanceDays,
  PerformanceRecord,
  PerformanceSummary,
} from '@/lib/sdk/modules/model-performance'
import { getClient } from '@/services/agent-client'

export type PerformanceView = 'speed' | 'traffic'

/** 请求列表每页条数；默认只加载最近一页，其余按需「加载更多」。 */
export const REQUEST_PAGE_SIZE = 50

interface ModelPerformanceState {
  computerId: number
  days: PerformanceDays
  view: PerformanceView
  /** 请求列表筛选：只看问题（服务端 outcome <> 'completed'，含中断）；默认关。 */
  problemOnly: boolean
  /** 请求列表是否只保留模型调用（服务端过滤）；页面默认只看模型。 */
  modelOnly: boolean
  summary: PerformanceSummary | null
  /** 问题请求：按影响排序，前 5 条。 */
  problems: PerformanceRecord[]
  /** 当前已加载的请求列表（默认最近 50 条，可加载更多）。 */
  records: PerformanceRecord[]
  recordsTotal: number
  /** 已请求到的服务端 offset；用于加载更多，不因 id 去重回退。 */
  recordsOffset: number
  recordsLoadingMore: boolean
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
  loadMore: () => Promise<void>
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
  problems: [] as PerformanceRecord[],
  records: [] as PerformanceRecord[],
  recordsTotal: 0,
  recordsOffset: 0,
  recordsLoadingMore: false,
  selected: null as PerformanceRecord | null,
  loading: false,
  error: null as string | null,
}

const errorText = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback

export const useModelPerformanceStore = create<ModelPerformanceState>()((set, get) => {
  // 查询上下文代次：电脑/时间窗/筛选变化或整页刷新时推进，用于丢弃过期响应。
  let generation = 0
  // 整页刷新与加载更多各自独立的自增序号，避免互相作废。
  let latestRefreshId = 0
  let latestLoadMoreId = 0
  // 当前分页窗口；加载更多必须复用同一窗口，否则 offset 会错位。
  let activeSince = 0
  let activeUntil = 0
  return {
    ...initialState,
    selectComputer: (computerId) => {
      if (get().computerId === computerId) return
      generation += 1
      set({
        computerId,
        summary: null,
        problems: [],
        records: [],
        recordsTotal: 0,
        recordsOffset: 0,
        recordsLoadingMore: false,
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
      set({
        problemOnly,
        records: [],
        recordsTotal: 0,
        recordsOffset: 0,
        recordsLoadingMore: false,
        selected: null,
      })
      void get().refresh()
    },
    setModelOnly: (modelOnly) => {
      if (get().modelOnly === modelOnly) return
      generation += 1
      set({
        modelOnly,
        records: [],
        recordsTotal: 0,
        recordsOffset: 0,
        recordsLoadingMore: false,
        selected: null,
      })
      void get().refresh()
    },
    openRecord: (record) => set({ selected: record }),
    closeRecord: () => set({ selected: null }),
    loadMore: async () => {
      const state = get()
      // refresh 一开始就置 loading=true：此窗口内不得再发起 load-more，
      // 否则会用旧 offset 拼到刷新后的首页上，造成静默跳页。
      if (!state.computerId || state.recordsLoadingMore || state.loading) return
      if (state.recordsOffset >= state.recordsTotal) return
      const gen = generation
      const requestId = ++latestLoadMoreId
      const { computerId, modelOnly, problemOnly, recordsOffset } = state
      set({ recordsLoadingMore: true, error: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const page = await client.modelPerformance.list({
          computerId,
          since: activeSince,
          until: activeUntil,
          order: 'recent',
          limit: REQUEST_PAGE_SIZE,
          offset: recordsOffset,
          modelOnly,
          problemOnly,
        })
        if (gen !== generation || requestId !== latestLoadMoreId) return
        // offset 分页在实时写库下会重复/跳行：按 id 去重，避免重复行。
        const seen = new Set(get().records.map((record) => record.id))
        const merged = [...get().records, ...page.items.filter((record) => !seen.has(record.id))]
        set({
          records: merged,
          recordsOffset: recordsOffset + page.items.length,
          recordsTotal: page.total,
          recordsLoadingMore: false,
        })
      } catch (error) {
        if (gen !== generation || requestId !== latestLoadMoreId) return
        set({ recordsLoadingMore: false, error: errorText(error, '加载更多失败') })
      }
    },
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
      set({ loading: true, error: null, recordsLoadingMore: false })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const until = Date.now()
        const since = until - targetDays * 24 * 60 * 60 * 1000
        activeSince = since
        activeUntil = until
        const bucket = targetDays === 1 ? 'hour' : 'day'
        const [summary, problems, records] = await Promise.all([
          client.modelPerformance.summary({ computerId, since, until, bucket }),
          // 顶部「问题请求」区块保持原有「按影响排序前 5 条」口径（P2 不在 S2 范围）。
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
            limit: REQUEST_PAGE_SIZE,
            offset: 0,
            modelOnly,
            problemOnly,
          }),
        ])
        if (gen !== generation || requestId !== latestRefreshId) return
        set({
          summary,
          problems: problems.items,
          records: records.items,
          recordsTotal: records.total,
          recordsOffset: records.items.length,
          days: targetDays,
          loading: false,
        })
      } catch (error) {
        if (gen !== generation || requestId !== latestRefreshId) return
        set({ loading: false, error: errorText(error, '读取模型性能失败') })
      }
    },
    reset: () => {
      generation += 1
      set(initialState)
    },
  }
})
