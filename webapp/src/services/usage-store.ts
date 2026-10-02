import { create } from 'zustand'
import { errorText } from '@/lib/sdk'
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
          error: errorText(error),
        })
      }
    },
    refreshCcusage: async () => {
      // ccusage 状态与报告是两条独立请求：报告刷新不能取消它，否则并发首屏会把状态吞掉。
      // 过期判断只按 computerId，切换电脑时旧响应自然被丢弃。
      const computerId = get().computerId
      if (!computerId) return
      set({ ccusageLoading: true, ccusageError: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const status = await client.usage.ccusageStatus({ computerId })
        if (get().computerId !== computerId) return
        set({ ccusageStatus: status, ccusageLoading: false })
      } catch (error) {
        if (get().computerId !== computerId) return
        set({
          ccusageLoading: false,
          ccusageError: errorText(error),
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
          ccusageError: errorText(error),
        })
      }
    },
    reset: () => {
      latestRequestId += 1
      set(initialState)
    },
  }
})
