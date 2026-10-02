import { create } from 'zustand'
import type {
  SearchStatusResponse,
  ServerConfigListResponse,
  ServerConfigUpdateEntry,
} from '@/lib/schemas/search-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'

interface SearchManagementState {
  status: SearchStatusResponse | null
  loading: boolean
  error: string | null
  rebuilding: boolean
  rebuildError: string | null
  config: ServerConfigListResponse | null
  configLoading: boolean
  configError: string | null
  savingConfig: boolean
  saveConfigError: string | null
  /** 保存结果里"要求清除但本来就没有"的键：如实提示，而不是假装清掉了。 */
  saveNotice: string | null
  refresh: () => Promise<void>
  loadConfig: () => Promise<void>
  saveConfig: (entries: ServerConfigUpdateEntry[]) => Promise<boolean>
  requestRebuild: () => Promise<void>
  reset: () => void
}

const initialState = {
  status: null as SearchStatusResponse | null,
  loading: false,
  error: null as string | null,
  rebuilding: false,
  rebuildError: null as string | null,
  config: null as ServerConfigListResponse | null,
  configLoading: false,
  configError: null as string | null,
  savingConfig: false,
  saveConfigError: null as string | null,
  saveNotice: null as string | null,
}

export const useSearchManagementStore = create<SearchManagementState>()((set) => {
  // 状态与配置各自一个代次：两者在同一屏并发加载，共用一个计数器会让后发的请求
  // 把先发请求的响应丢弃（页面会一直停在"正在读取"）。
  let statusRequestId = 0
  let configRequestId = 0

  async function refresh(): Promise<void> {
    const requestId = ++statusRequestId
    set({ loading: true, error: null })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const status = await client.search.status()
      if (requestId !== statusRequestId) return
      set({ status, loading: false })
    } catch (error) {
      if (requestId !== statusRequestId) return
      set({ loading: false, error: errorText(error) })
    }
  }

  async function loadConfig(): Promise<void> {
    const requestId = ++configRequestId
    set({ configLoading: true, configError: null })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const config = await client.search.config()
      if (requestId !== configRequestId) return
      set({ config, configLoading: false })
    } catch (error) {
      if (requestId !== configRequestId) return
      set({ configLoading: false, configError: errorText(error) })
    }
  }

  return {
    ...initialState,
    refresh,
    loadConfig,
    saveConfig: async (entries) => {
      set({ savingConfig: true, saveConfigError: null, saveNotice: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        // 串行：先提交，再回读配置与状态，确保界面显示的是"这次保存之后"的事实。
        const receipts = await client.search.updateConfig(entries)
        const config = await client.search.config()
        const status = await client.search.status()
        const clearedNothing = receipts.items.some(
          (receipt) => 'cleared' in receipt && receipt.cleared === false,
        )
        set({
          config,
          status,
          savingConfig: false,
          saveNotice: clearedNothing ? '部分项本来就没有自定义值，无需清除。' : null,
        })
        return true
      } catch (error) {
        set({ savingConfig: false, saveConfigError: errorText(error) })
        return false
      }
    },
    requestRebuild: async () => {
      set({ rebuilding: true, rebuildError: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        await client.search.rebuild()
        await refresh()
        set({ rebuilding: false })
      } catch (error) {
        set({ rebuilding: false, rebuildError: errorText(error) })
      }
    },
    reset: () => {
      statusRequestId += 1
      configRequestId += 1
      set(initialState)
    },
  }
})
