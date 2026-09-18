/**
 * User Store — Human 用户列表的全局内存缓存
 *
 * 用户数据由 Server 中心持有，本 store 作为前端缓存。
 * 通过 SDK client.user.* 读取；随 APP 启动加载（与 agent/computer 一致）。
 */
import { create } from 'zustand'
import { SdkError } from '@/lib/sdk/errors'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import { getClient } from '@/services/agent-client'
import type { StoreRefreshOptions } from '@/services/store-refresh-options'

interface UserState {
  users: HumanUser[]
  loading: boolean
  error: string | null
}

interface UserActions {
  fetchUsers: (options?: StoreRefreshOptions) => Promise<void>
  getUser: (id: number) => HumanUser | undefined
  clearError: () => void
}

export type UserStore = UserState & UserActions

export const useUserStore = create<UserStore>()((set, get) => ({
  users: [],
  loading: false,
  error: null,

  fetchUsers: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const users = await client.user.list()
      if (options?.shouldCommit?.() !== false) set({ users, loading: false })
    } catch (e) {
      if (options?.shouldCommit?.() !== false)
        set({ loading: false, error: e instanceof SdkError ? e.message : '加载用户列表失败' })
      if (options?.throwOnError) throw e
    }
  },

  getUser: (id) => get().users.find((user) => user.id === id),

  clearError: () => set({ error: null }),
}))
