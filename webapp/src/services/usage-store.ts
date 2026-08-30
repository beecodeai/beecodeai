import { create } from 'zustand'
import type { CcusageStatus, UsageReport } from '@/lib/sdk/modules/usage'
import { getClient } from '@/services/agent-client'

type UsageDays = 7 | 14 | 30

interface UsageState {
  computerId: number
  report: UsageReport | null
  days: UsageDays
  pendingDays: UsageDays | null
  loading: boolean
  error: string | null
  ccusageStatus: CcusageStatus | null
  ccusageLoading: boolean
  ccusageError: string | null
  selectComputer: (computerId: number) => void
  setDays: (days: UsageDays) => void
  refresh: (days?: UsageDays) => Promise<void>
  refreshCcusage: () => Promise<void>
  installCcusage: () => Promise<void>
  reset: () => void
}

const initialState = {
  computerId: 0,
  report: null,
  days: 7 as UsageDays,
  pendingDays: null as UsageDays | null,
  loading: false,
  error: null,
  ccusageStatus: null as CcusageStatus | null,
  ccusageLoading: false,
  ccusageError: null as string | null,
}

export const useUsageStore = create<UsageState>()((set, get) => {
  let latestRequestId = 0

  return {
    ...initialState,
    selectComputer: (computerId) => {
      if (get().computerId === computerId) return
      latestRequestId += 1
      set({
        computerId,
        report: null,
        pendingDays: null,
        loading: false,
        error: null,
        ccusageStatus: null,
        ccusageLoading: false,
        ccusageError: null,
      })
    },
    setDays: (days) =>
      set((state) => {
        if (state.days === days) return state
        return { pendingDays: days, error: null }
      }),
    refresh: async (days?: UsageDays) => {
      const requestId = ++latestRequestId
      const targetDays = days ?? get().pendingDays ?? get().days
      const computerId = get().computerId
      if (!computerId) {
        set({ days: targetDays, error: '请选择电脑' })
        return
      }
      // If called directly (not via setDays), set pendingDays
      const currentPending = get().pendingDays
      if (!currentPending) {
        set({ pendingDays: targetDays, loading: true, error: null })
      } else {
        set({ loading: true, error: null })
      }
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const report = await client.usage.generate({ computerId: computerId, days: targetDays })
        if (get().computerId !== computerId || requestId !== latestRequestId) return
        const pendingDays = get().pendingDays
        set({
          report,
          days: pendingDays ?? targetDays,
          pendingDays: null,
          loading: false,
        })
      } catch (error) {
        if (get().computerId !== computerId || requestId !== latestRequestId) return
        set({
          loading: false,
          pendingDays: null,
          error: error instanceof Error ? error.message : '生成用量统计失败',
        })
      }
    },
    refreshCcusage: async () => {
      const requestId = ++latestRequestId
      const computerId = get().computerId
      if (!computerId) return
      set({ ccusageLoading: true, ccusageError: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const status = await client.usage.ccusageStatus({ computerId })
        if (get().computerId !== computerId || requestId !== latestRequestId) return
        set({ ccusageStatus: status, ccusageLoading: false })
      } catch (error) {
        if (get().computerId !== computerId || requestId !== latestRequestId) return
        set({
          ccusageLoading: false,
          ccusageError: error instanceof Error ? error.message : '无法读取 ccusage 状态',
        })
      }
    },
    installCcusage: async () => {
      const computerId = get().computerId
      if (!computerId) return
      const current = get().ccusageStatus
      set({
        ccusageStatus: {
          installable: current?.installable ?? true,
          available: current?.available ?? false,
          ...(current?.version ? { version: current.version } : {}),
          installing: true,
        },
        ccusageError: null,
      })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        await client.usage.ccusageInstall({ computerId })
      } catch (error) {
        if (get().computerId !== computerId) return
        set({
          ccusageStatus: current,
          ccusageError: error instanceof Error ? error.message : '无法开始安装 ccusage',
        })
      }
    },
    reset: () => {
      latestRequestId += 1
      set(initialState)
    },
  }
})
