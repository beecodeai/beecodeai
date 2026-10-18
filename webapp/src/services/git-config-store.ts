import { create } from 'zustand'
import type { ServerConfigListResponse, ServerConfigUpdateEntry } from '@/lib/schemas/search-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'

interface GitConfigState {
  config: ServerConfigListResponse | null
  configLoading: boolean
  configError: string | null
  saving: boolean
  saveError: string | null
  /** 保存结果里"要求清除但本来就没有"的键：如实提示，而不是假装清掉了。 */
  saveNotice: string | null
  testing: boolean
  /** 连接测试失败：errorText（含错误码），来源是 SdkError。 */
  testError: string | null
  /** 连接测试成功时 Gitea 返回的版本；测试前/失败/保存后为 null。 */
  testVersion: string | null
  loadConfig: () => Promise<void>
  saveConfig: (entries: ServerConfigUpdateEntry[]) => Promise<boolean>
  testConnection: () => Promise<void>
  reset: () => void
}

const initialState = {
  config: null as ServerConfigListResponse | null,
  configLoading: false,
  configError: null as string | null,
  saving: false,
  saveError: null as string | null,
  saveNotice: null as string | null,
  testing: false,
  testError: null as string | null,
  testVersion: null as string | null,
}

export const useGitConfigStore = create<GitConfigState>()((set) => {
  let configRequestId = 0

  async function loadConfig(): Promise<void> {
    const requestId = ++configRequestId
    set({ configLoading: true, configError: null })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const config = await client.gitea.config()
      if (requestId !== configRequestId) return
      set({ config, configLoading: false })
    } catch (error) {
      if (requestId !== configRequestId) return
      set({ configLoading: false, configError: errorText(error) })
    }
  }

  return {
    ...initialState,
    loadConfig,
    // 提交 → 重新回读 → 重置测试态：保证保存后 items 与表单一致（不再 dirty），
    // 且连接状态回到「未测试」（配置已变，旧版本作废）。
    saveConfig: async (entries) => {
      set({ saving: true, saveError: null, saveNotice: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const receipts = await client.gitea.updateConfig(entries)
        const config = await client.gitea.config()
        const clearedNothing = receipts.items.some(
          (receipt) => 'cleared' in receipt && receipt.cleared === false,
        )
        set({
          config,
          saving: false,
          saveNotice: clearedNothing ? '部分项本来就没有自定义值，无需清除。' : null,
          testError: null,
          testVersion: null,
        })
        return true
      } catch (error) {
        set({ saving: false, saveError: errorText(error) })
        return false
      }
    },
    testConnection: async () => {
      set({ testing: true, testError: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const result = await client.gitea.testConnection()
        set({ testing: false, testVersion: result.version, testError: null })
      } catch (error) {
        set({ testing: false, testError: errorText(error), testVersion: null })
      }
    },
    reset: () => {
      configRequestId += 1
      set(initialState)
    },
  }
})
