import { create } from 'zustand'
import type { GiteaOrgStatus, GiteaSyncAllResult, GiteaSyncStatus } from '@/lib/schemas/gitea-api'
import type { ServerConfigListResponse, ServerConfigUpdateEntry } from '@/lib/schemas/search-api'
import { errorSummary, errorText, formatErrorDetail } from '@/lib/sdk'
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
  /** 内置仓库：组织检查结果；检查请求本身失败时为 null 并置 orgError。 */
  org: GiteaOrgStatus | null
  orgLoading: boolean
  /** 检查请求失败（网络 / 服务端 500），不是组织状态本身。 */
  orgError: string | null
  orgErrorDetail: string | null
  orgEnsuring: boolean
  /** 初始化失败的可读原因；保存成功 / 重新检查时清空。 */
  orgEnsureError: string | null
  orgEnsureDetail: string | null
  /** 自动同步状态；读取失败时为上一次成功值（可能为 null）。 */
  sync: GiteaSyncStatus | null
  syncError: string | null
  syncLoading: boolean
  syncing: boolean
  syncAllError: string | null
  loadConfig: () => Promise<void>
  saveConfig: (entries: ServerConfigUpdateEntry[]) => Promise<boolean>
  testConnection: () => Promise<void>
  loadOrgStatus: () => Promise<void>
  /** 返回 created；失败返回 null（错误已写进 orgEnsureError）。 */
  ensureOrg: () => Promise<boolean | null>
  loadSyncStatus: () => Promise<void>
  syncAll: () => Promise<GiteaSyncAllResult | null>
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
  org: null as GiteaOrgStatus | null,
  orgLoading: false,
  orgError: null as string | null,
  orgErrorDetail: null as string | null,
  orgEnsuring: false,
  orgEnsureError: null as string | null,
  orgEnsureDetail: null as string | null,
  sync: null as GiteaSyncStatus | null,
  syncError: null as string | null,
  syncLoading: false,
  syncing: false,
  syncAllError: null as string | null,
}

/**
 * 内置仓库卡的状态与动作。
 *
 * 与连接测试的关键差别：组织检查的失败是"状态"而不是错误页，服务端不抛业务错误；
 * 这里只兜住传输 / 服务端异常。orgEnsureError 是动作失败，保存或重新检查时必须清掉，
 * 否则旧失败块会和新状态并存。
 */
export const useGitConfigStore = create<GitConfigState>()((set) => {
  let configRequestId = 0
  let orgRequestId = 0
  let syncRequestId = 0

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

  async function loadOrgStatus(): Promise<void> {
    const requestId = ++orgRequestId
    set({
      orgLoading: true,
      orgEnsuring: false,
      orgError: null,
      orgErrorDetail: null,
      orgEnsureError: null,
      orgEnsureDetail: null,
    })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const org = await client.gitea.orgStatus()
      if (requestId !== orgRequestId) return
      set({ org, orgLoading: false })
    } catch (error) {
      if (requestId !== orgRequestId) return
      // 主文案是固定句；原始 message / 堆栈只进「查看详情」，避免 "fetch failed" 直出。
      console.error(error, '[git-config] orgStatus')
      set({
        orgLoading: false,
        orgError: '读取组织状态失败，请检查网络后重试。',
        orgErrorDetail: formatErrorDetail(error),
      })
    }
  }

  async function loadSyncStatus(): Promise<void> {
    const requestId = ++syncRequestId
    set({ syncLoading: true, syncError: null })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const sync = await client.gitea.syncStatus()
      if (requestId !== syncRequestId) return
      set({ sync, syncLoading: false })
    } catch (error) {
      if (requestId !== syncRequestId) return
      console.error(error, '[git-config] syncStatus')
      set({ syncLoading: false, syncError: '读取同步状态失败，请稍后重试。' })
    }
  }

  async function runSyncAll(): Promise<GiteaSyncAllResult | null> {
    set({ syncing: true, syncAllError: null })
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const result = await client.gitea.syncAll()
      await loadSyncStatus()
      set({ syncing: false })
      return result
    } catch (error) {
      set({ syncing: false, syncAllError: errorText(error) })
      return null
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
          orgEnsureError: null,
          orgEnsureDetail: null,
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
    loadOrgStatus,
    ensureOrg: async () => {
      const requestId = ++orgRequestId
      set({
        orgEnsuring: true,
        orgLoading: false,
        orgError: null,
        orgErrorDetail: null,
        orgEnsureError: null,
        orgEnsureDetail: null,
      })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const result = await client.gitea.ensureOrg()
        if (requestId !== orgRequestId) return null
        const { created, ...org } = result
        set({ org, orgEnsuring: false })
        return created
      } catch (error) {
        if (requestId !== orgRequestId) return null
        set({
          orgEnsuring: false,
          orgEnsureError: errorSummary(error, '组织初始化失败，请稍后重试'),
          orgEnsureDetail: formatErrorDetail(error),
        })
        return null
      }
    },
    loadSyncStatus,
    syncAll: runSyncAll,
    reset: () => {
      configRequestId += 1
      orgRequestId += 1
      syncRequestId += 1
      set(initialState)
    },
  }
})
