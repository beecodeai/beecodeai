import { create } from 'zustand'
import type {
  ObservationRecord,
  ObservationSummary,
  PerformanceDays,
} from '@/lib/sdk/modules/model-observation'
import { getClient } from '@/services/agent-client'

export type PerformanceView = 'speed' | 'traffic'

interface ModelObservationState {
  computerId: number
  days: PerformanceDays
  view: PerformanceView
  summary: ObservationSummary | null
  problems: ObservationRecord[]
  loading: boolean
  error: string | null
  selectComputer: (computerId: number) => void
  setDays: (days: PerformanceDays) => void
  setView: (view: PerformanceView) => void
  refresh: (days?: PerformanceDays) => Promise<void>
  reset: () => void
}

const initialState = {
  computerId: 0,
  days: 1 as PerformanceDays,
  view: 'speed' as PerformanceView,
  summary: null as ObservationSummary | null,
  problems: [] as ObservationRecord[],
  loading: false,
  error: null as string | null,
}

export const useModelObservationStore = create<ModelObservationState>()((set, get) => {
  let latestRequestId = 0
  return {
    ...initialState,
    selectComputer: (computerId) => {
      if (get().computerId === computerId) return
      latestRequestId += 1
      set({ computerId, summary: null, problems: [], loading: false, error: null })
    },
    setDays: (days) => set({ days, error: null }),
    setView: (view) => set({ view }),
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
        const [summary, problems] = await Promise.all([
          client.modelObservation.summary({ computerId, since, until, bucket }),
          client.modelObservation.list({
            computerId,
            since,
            until,
            order: 'impact',
            limit: 5,
          }),
        ])
        if (get().computerId !== computerId || requestId !== latestRequestId) return
        set({ summary, problems: problems.items, days: targetDays, loading: false })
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
