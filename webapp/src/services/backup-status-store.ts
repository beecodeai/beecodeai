import { create } from 'zustand'
import { errorText } from '@/lib/sdk'
import type { BackupStatus } from '@/lib/sdk/modules/server'
import { getClient } from '@/services/agent-client'

interface BackupStatusState {
  /** 超管门禁：非超管不请求（RPC 为 superadmin）。由 use-app-state 按当前登录人同步。 */
  enabled: boolean
  status: BackupStatus | null
  loading: boolean
  error: string | null
  loadingMore: boolean
  loadMoreError: string | null
}

interface BackupStatusActions {
  setEnabled: (enabled: boolean) => void
  refresh: () => Promise<void>
  loadMore: () => Promise<void>
  reset: () => void
}

export type BackupStatusStore = BackupStatusState & BackupStatusActions

const initialState: BackupStatusState = {
  enabled: false,
  status: null,
  loading: false,
  error: null,
  loadingMore: false,
  loadMoreError: null,
}

/**
 * 宿主备份状态的旁路 store。
 *
 * - 只读一个 RPC（server/backup/status），失败/未执行判定都在服务端。
 * - enabled 由 use-app-state 按当前登录人同步；消费端的拉取 effect 依赖它，
 *   enabled 从 false→true 时会自动补拉一次，避免首帧 no-op 后空白。
 * - 不进 app-data：避免服务器级旁路状态阻塞 App 启动。
 */
export const useBackupStatusStore = create<BackupStatusStore>()((set, get) => {
  // 代次：reset / 重新 refresh 时让旧的在途请求结果失效。
  let requestId = 0

  return {
    ...initialState,

    setEnabled: (enabled) => set({ enabled }),

    refresh: async () => {
      if (!get().enabled) return
      const client = getClient()
      if (!client) return
      const id = ++requestId
      set({ loading: true, error: null, loadMoreError: null })
      try {
        const status = await client.server.backupStatus()
        if (id !== requestId) return
        set({ status, loading: false })
      } catch (error) {
        if (id !== requestId) return
        set({ loading: false, error: errorText(error) })
      }
    },

    loadMore: async () => {
      const current = get().status
      if (!get().enabled || !current || current.nextCursor === null || get().loadingMore) return
      const client = getClient()
      if (!client) return
      const id = requestId
      set({ loadingMore: true, loadMoreError: null })
      try {
        const next = await client.server.backupStatus(current.nextCursor)
        if (id !== requestId) return
        const latest = get().status
        if (!latest) return
        set({
          status: { ...latest, ...next, history: [...latest.history, ...next.history] },
          loadingMore: false,
        })
      } catch (error) {
        if (id !== requestId) return
        set({ loadingMore: false, loadMoreError: errorText(error) })
      }
    },

    reset: () => {
      requestId += 1
      set(initialState)
    },
  }
})
