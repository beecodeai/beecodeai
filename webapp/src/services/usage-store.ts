import { create } from 'zustand'
import type { UsageReport } from '@/lib/sdk/modules/usage'
import { getClient } from '@/services/agent-client'

type UsageDays = 7 | 14 | 30

interface UsageState {
  report: UsageReport | null
  days: UsageDays
  loading: boolean
  error: string | null
  refresh: (days?: UsageDays) => Promise<void>
  reset: () => void
}

const initialState = {
  report: null,
  days: 7 as UsageDays,
  loading: false,
  error: null,
}

export const useUsageStore = create<UsageState>()((set, get) => ({
  ...initialState,
  refresh: async (days = get().days) => {
    if (get().loading) return
    set({ days, loading: true, error: null })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 daemon')
      const report = await client.usage.generate(days)
      set({ report, loading: false })
    } catch (error) {
      set({
        loading: false,
        error: error instanceof Error ? error.message : '生成用量统计失败',
      })
    }
  },
  reset: () => set(initialState),
}))
