/**
 * Credential Store — 凭证元数据的客户端唯一归属（SSOT）
 *
 * 单一投影：credential/list()，供凭证列表页、凭证详情、任务凭证候选与「我的-凭证」计数使用。
 * 凭证不再归属代码库，也没有库维度投影。
 *
 * 失效规则（任务 44278 提案 §9.3）：任何改变「任务与凭证授权关系」或凭证可见性的写操作成功后，
 * 都让本 store 失效并重拉 credential/list（含 taskCount）。任务侧写操作在 task-store / 任务卡里
 * 调用 refreshCredentials()，页面不要各自持有副本。
 */
import { create } from 'zustand'
import { errorText } from '@/lib/sdk'
import type { SdkClient } from '@/lib/sdk/client.js'
import type {
  CreateCredentialParams,
  CredentialSummary,
  TemporaryCredentialResult,
  UpdateCredentialParams,
} from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'
import type { StoreRefreshOptions } from '@/services/store-refresh-options'

/** 凭证 store 本地的刷新选项：force 仅本 store 使用，不改共享 StoreRefreshOptions。 */
type CredentialRefreshOptions = StoreRefreshOptions & { force?: boolean }

interface CredentialState {
  credentials: CredentialSummary[]
  loading: boolean
  error: string | null
  /** 是否已完成过一次加载（成功或失败）；用于深链/刷新时判断要不要补拉。 */
  loaded: boolean
}

interface CredentialActions {
  fetchCredentials: (options?: CredentialRefreshOptions) => Promise<void>
  /** 失效在途读并强制重拉；任务授权/关闭等写操作后调用（taskCount 与可见性都会变）。 */
  refreshCredentials: () => Promise<void>
  /** 只失效缓存，不立即重拉（下次挂载/使用时重拉）。 */
  invalidateCredentials: () => void

  createCredential: (params: CreateCredentialParams) => Promise<CredentialSummary>
  updateCredential: (params: UpdateCredentialParams) => Promise<CredentialSummary>
  deleteCredential: (id: number) => Promise<void>
  createTemporaryCredential: (params: {
    taskId: number
    name: string
    content: string
    contentEncoding: 'utf8' | 'base64'
  }) => Promise<TemporaryCredentialResult>
  createTemporaryCredentialFromModelProvider: (params: {
    taskId: number
    modelProviderId: number
  }) => Promise<TemporaryCredentialResult>

  /** 换账号/登出时由 app-data 调用：清数据与在途请求。 */
  reset: () => void
  clearError: () => void
}

export type CredentialStore = CredentialState & CredentialActions

const initialState = {
  credentials: [] as CredentialSummary[],
  loading: false,
  error: null as string | null,
  loaded: false,
}

// ---------------------------------------------------------------------------
// 在途请求与连接代际
// ---------------------------------------------------------------------------

let activeClient: SdkClient | null = null
let connectionGeneration = 0
let credentialsRequestSeq = 0
let globalInFlight: Promise<void> | null = null

/** 让在途的全局读失效：bump 序号并丢弃 in-flight，后续 fetch 会真实重拉。 */
function invalidateGlobalReads(): void {
  credentialsRequestSeq += 1
  globalInFlight = null
}

export const useCredentialStore = create<CredentialStore>()((set, get) => {
  /**
   * 换 client（换账号/换服务器）时清空数据、在途与序号，
   * 避免旧请求写进新账号的 store（对齐 runtime-info-store 的 generation 思路）。
   */
  function syncClient(): SdkClient | null {
    const client = getClient()
    if (client !== activeClient) {
      activeClient = client
      connectionGeneration += 1
      credentialsRequestSeq = 0
      globalInFlight = null
      set(initialState)
    }
    return client
  }

  function resetInternal(): void {
    connectionGeneration += 1
    activeClient = getClient()
    credentialsRequestSeq = 0
    globalInFlight = null
    set(initialState)
  }

  return {
    ...initialState,

    fetchCredentials: (options) => {
      const client = syncClient()
      if (!client) {
        if (options?.throwOnError) return Promise.reject(new Error('未连接服务器'))
        return Promise.resolve()
      }
      // cache hit：已加载且无错误；force 或已有错误时绕过（失败重试因此能重发）。
      if (!options?.force && get().loaded && !get().error) return Promise.resolve()
      if (globalInFlight) return globalInFlight

      const generation = connectionGeneration
      const seq = ++credentialsRequestSeq
      const commit = () =>
        generation === connectionGeneration &&
        seq === credentialsRequestSeq &&
        options?.shouldCommit?.() !== false
      if (commit()) set({ loading: true, error: null })

      let request: Promise<void>
      request = (async () => {
        try {
          const credentials = await client.credential.list()
          if (!commit()) return
          set({ credentials, loading: false, loaded: true })
        } catch (error) {
          if (!commit()) {
            if (options?.throwOnError) throw error
            return
          }
          set({ loading: false, error: errorText(error), loaded: true })
          if (options?.throwOnError) throw error
        }
      })().finally(() => {
        if (globalInFlight === request) globalInFlight = null
      })
      globalInFlight = request
      return request
    },

    refreshCredentials: () => {
      invalidateGlobalReads()
      return get()
        .fetchCredentials({ force: true })
        .catch(() => undefined)
    },

    invalidateCredentials: () => {
      invalidateGlobalReads()
      set({ loaded: false, loading: false })
    },

    createCredential: async (params) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      const created = await client.credential.create(params)
      set((state) => ({
        loading: false,
        ...(state.loaded
          ? {
              credentials: [created, ...state.credentials.filter((item) => item.id !== created.id)],
            }
          : {}),
      }))
      invalidateGlobalReads()
      return created
    },

    updateCredential: async (params) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      const updated = await client.credential.update(params)
      set((state) => {
        if (!state.loaded) return { loading: false }
        const exists = state.credentials.some((item) => item.id === updated.id)
        return {
          loading: false,
          credentials: exists
            ? state.credentials.map((item) => (item.id === updated.id ? updated : item))
            : [updated, ...state.credentials],
        }
      })
      invalidateGlobalReads()
      return updated
    },

    deleteCredential: async (id) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      await client.credential.delete({ id })
      // 软删后服务端读侧过滤；不本地猜结果，失效在途读后重拉列表。
      invalidateGlobalReads()
      await get()
        .fetchCredentials({ force: true })
        .catch(() => undefined)
    },

    createTemporaryCredential: async (params) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      const result = await client.credential.createTemporary(params)
      // 返回值不足以合成完整 summary；先让在途全局读失效，再强制刷新（避免返回更早的在途结果）。
      invalidateGlobalReads()
      void get()
        .fetchCredentials({ force: true })
        .catch(() => undefined)
      return result
    },

    createTemporaryCredentialFromModelProvider: async (params) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      const result = await client.credential.createTemporaryFromModelProvider(params)
      // 与文件临时凭证同一套失效规则：先丢弃在途读，再强制刷新完整 summary。
      invalidateGlobalReads()
      void get()
        .fetchCredentials({ force: true })
        .catch(() => undefined)
      return result
    },

    reset: resetInternal,
    clearError: () => set({ error: null }),
  }
})
