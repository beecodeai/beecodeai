import { create } from 'zustand'
import type { UsageReport } from '@/lib/sdk/modules/usage'
import { getClient } from '@/services/agent-client'

type UsageDays = 7 | 14 | 30

interface UsageState {
  computerId: string
  report: UsageReport | null
  days: UsageDays
  loading: boolean
  error: string | null
  selectComputer: (computerId: string) => void
  refresh: (days?: UsageDays) => Promise<void>
  reset: () => void
}

const initialState = {
  computerId: '',
  report: null,
  days: 7 as UsageDays,
  loading: false,
  error: null,
}

export const useUsageStore = create<UsageState>()((set, get) => ({
  ...initialState,
  selectComputer: (computerId) =>
    set((state) =>
      state.computerId === computerId
        ? state
        : { computerId, report: null, loading: false, error: null },
    ),
  refresh: async (days = get().days) => {
    if (get().loading) return
    const computerId = get().computerId
    if (!computerId) {
      set({ days, error: '请选择电脑' })
      return
    }
    set({ days, loading: true, error: null })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const report = await client.usage.generate({ computer_id: computerId, days })
      if (get().computerId !== computerId) return
      set({ report, loading: false })
    } catch (error) {
      if (get().computerId !== computerId) return
      set({
        loading: false,
        error: error instanceof Error ? error.message : '生成用量统计失败',
      })
    }
  },
  reset: () => set(initialState),
}))
