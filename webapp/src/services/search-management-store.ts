import { create } from 'zustand'
import type { SearchStatusResponse } from '@/lib/schemas/search-api'
import { getClient } from '@/services/agent-client'

interface SearchManagementState {
  status: SearchStatusResponse | null
  loading: boolean
  error: string | null
  rebuilding: boolean
  rebuildError: string | null
  refresh: () => Promise<void>
  requestRebuild: () => Promise<void>
  reset: () => void
}

const initialState = {
  status: null as SearchStatusResponse | null,
  loading: false,
  error: null as string | null,
  rebuilding: false,
  rebuildError: null as string | null,
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

export const useSearchManagementStore = create<SearchManagementState>()((set) => {
  let latestRequestId = 0

  async function refresh(): Promise<void> {
    const requestId = ++latestRequestId
    set({ loading: true, error: null })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const status = await client.search.status()
      if (requestId !== latestRequestId) return
      set({ status, loading: false })
    } catch (error) {
      if (requestId !== latestRequestId) return
      set({ loading: false, error: message(error, '读取搜索服务状态失败') })
    }
  }

  return {
    ...initialState,
    refresh,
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
      latestRequestId += 1
      set(initialState)
    },
  }
})
