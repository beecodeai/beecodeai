import { create } from 'zustand'
import { errorText } from '@/lib/sdk'
import type { CcusageStatus, UsageReport } from '@/lib/sdk/modules/usage'
import { getClient } from '@/services/agent-client'

type UsageDays = 7 | 14 | 30

interface UsageState {
  report: UsageReport | null
  days: UsageDays
  pendingDays: UsageDays | null
  loading: boolean
  error: string | null
  ccusageStatus: CcusageStatus | null
  ccusageLoading: boolean
  ccusageError: string | null
  setDays: (days: UsageDays) => void
  refresh: (computerId: number, days?: UsageDays) => Promise<void>
  refreshCcusage: (computerId: number) => Promise<void>
  installCcusage: (computerId: number) => Promise<void>
  reset: () => void
}

const initialState = {
  report: null,
  days: 7 as UsageDays,
  pendingDays: null as UsageDays | null,
  loading: false,
  error: null as string | null,
  ccusageStatus: null as CcusageStatus | null,
  ccusageLoading: false,
  ccusageError: null as string | null,
}

/**
 * 用量数据 store。
 *
 * 选中的电脑由 model-performance-store 统一持有，这里的方法都接收 computerId；
 * 内部只记「当前缓存属于哪台电脑」用于丢弃跨电脑的过期响应，不对外暴露选择。
 */
export const useUsageStore = create<UsageState>()((set, get) => {
  let latestRequestId = 0
  let activeComputerId = 0

  function syncComputer(computerId: number): void {
    if (activeComputerId === computerId) return
    activeComputerId = computerId
    // 换电脑：清掉上一台的报告与 ccusage 状态，避免短暂显示别人的数据
    set({
      report: null,
      pendingDays: null,
      loading: false,
      error: null,
      ccusageStatus: null,
      ccusageLoading: false,
      ccusageError: null,
    })
  }

  return {
    ...initialState,
    setDays: (days) =>
      set((state) => {
        if (state.days === days) return state
        return { pendingDays: days, error: null }
      }),
    refresh: async (computerId, days) => {
      syncComputer(computerId)
      const requestId = ++latestRequestId
      const targetDays = days ?? get().pendingDays ?? get().days
      if (!computerId) {
        set({ days: targetDays, error: '请选择电脑' })
        return
      }
      const currentPending = get().pendingDays
      if (!currentPending) {
        set({ pendingDays: targetDays, loading: true, error: null })
      } else {
        set({ loading: true, error: null })
      }
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const report = await client.usage.generate({ computerId, days: targetDays })
        if (activeComputerId !== computerId || requestId !== latestRequestId) return
        const pendingDays = get().pendingDays
        set({
          report,
          days: pendingDays ?? targetDays,
          pendingDays: null,
          loading: false,
        })
      } catch (error) {
        if (activeComputerId !== computerId || requestId !== latestRequestId) return
        set({
          loading: false,
          pendingDays: null,
          error: errorText(error),
        })
      }
    },
    refreshCcusage: async (computerId) => {
      syncComputer(computerId)
      if (!computerId) return
      // ccusage 状态与报告是两条独立请求：报告刷新不能取消它，否则并发首屏会把状态吞掉。
      set({ ccusageLoading: true, ccusageError: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const status = await client.usage.ccusageStatus({ computerId })
        if (activeComputerId !== computerId) return
        set({ ccusageStatus: status, ccusageLoading: false })
      } catch (error) {
        if (activeComputerId !== computerId) return
        set({
          ccusageLoading: false,
          ccusageError: errorText(error),
        })
      }
    },
    installCcusage: async (computerId) => {
      syncComputer(computerId)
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
        if (!client) throw new Error('未连接服务器')
        await client.usage.ccusageInstall({ computerId })
      } catch (error) {
        if (activeComputerId !== computerId) return
        set({
          ccusageStatus: current,
          ccusageError: errorText(error),
        })
      }
    },
    reset: () => {
      latestRequestId += 1
      activeComputerId = 0
      set(initialState)
    },
  }
})
