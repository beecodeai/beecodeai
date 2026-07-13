/**
 * Daemon Store — daemon 信息缓存（启动时拉取，全局只读）
 *
 * runtimeInfos 替代前端所有硬编码：RUNTIME_LABEL_MAP、BUILTIN_MODEL_RUNTIME_TYPES
 */

import { create } from 'zustand'
import type { DaemonInfo } from '@/lib/sdk/modules/daemon'
import { getClient } from '@/services/agent-client'

interface DaemonState {
  daemonInfo: DaemonInfo | null
  loading: boolean
  error: string | null
}

interface DaemonActions {
  fetchDaemonInfo: () => Promise<void>
}

export const useDaemonStore = create<DaemonState & DaemonActions>()((set) => ({
  daemonInfo: null,
  loading: false,
  error: null,

  fetchDaemonInfo: async () => {
    set({ loading: true, error: null })
    try {
      const client = getClient()
      if (!client) {
        set({ loading: false, error: '未连接 daemon' })
        return
      }
      const info = await client.daemon.info()
      set({ daemonInfo: info, loading: false })
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : '获取 daemon 信息失败'
      set({ loading: false, error: msg })
    }
  },
}))
