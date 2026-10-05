/**
 * Credential Store — Credential 元数据列表的全局内存缓存
 *
 * 凭证数据由 Server 中心持有，本 store 作为前端缓存，随 APP 启动加载（用于「我的」显示数量）。
 * 凭证是次要信息：刷新失败只记录 error，不阻塞 App 启动（见 app-data 的非阻塞刷新）。
 */
import { create } from 'zustand'
import { errorText } from '@/lib/sdk'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'
import type { StoreRefreshOptions } from '@/services/store-refresh-options'

interface CredentialState {
  credentials: CredentialSummary[]
  loading: boolean
  error: string | null
  /** 是否已完成过一次加载（成功或失败）；用于深链/刷新时判断要不要补拉。 */
  loaded: boolean
}

interface CredentialActions {
  fetchCredentials: (options?: StoreRefreshOptions) => Promise<void>
  clearError: () => void
}

export type CredentialStore = CredentialState & CredentialActions

export const useCredentialStore = create<CredentialStore>()((set) => ({
  credentials: [],
  loading: false,
  error: null,
  loaded: false,

  fetchCredentials: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接服务器')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const credentials = await client.credential.list()
      if (options?.shouldCommit?.() !== false) set({ credentials, loading: false, loaded: true })
    } catch (e) {
      if (options?.shouldCommit?.() !== false)
        set({ loading: false, error: errorText(e), loaded: true })
      if (options?.throwOnError) throw e
    }
  },

  clearError: () => set({ error: null }),
}))
