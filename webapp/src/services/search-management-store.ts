import { create } from 'zustand'
import type {
  SearchStatusResponse,
  ServerConfigListResponse,
  ServerConfigUpdateEntry,
} from '@/lib/schemas/search-api'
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

function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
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
      set({ loading: false, error: message(error, '读取搜索服务状态失败') })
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
      set({ configLoading: false, configError: message(error, '读取远程配置失败') })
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
        const clearedNothing = receipts.items
          .filter((receipt) => 'cleared' in receipt && receipt.cleared === false)
          .map((receipt) => receipt.key)
        set({
          config,
          status,
          savingConfig: false,
          saveNotice:
            clearedNothing.length > 0
              ? `以下键本来就没有配置，无需清除：${clearedNothing.join('、')}`
              : null,
        })
        return true
      } catch (error) {
        set({ savingConfig: false, saveConfigError: message(error, '保存远程配置失败') })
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
        set({ rebuilding: false, rebuildError: message(error, '启动索引重建失败') })
      }
    },
    reset: () => {
      statusRequestId += 1
      configRequestId += 1
      set(initialState)
    },
  }
})
