/**
 * Credential Store — Credential 数据的客户端唯一归属（SSOT）
 *
 * 两个投影：
 * - 全局：credential/list()，供凭证列表页与「我的-凭证」计数使用；
 * - 库维度：credential/list({ repoId })，供代码库凭证区/库表单计数/任务凭证候选使用，
 *   额外含 shared（是否从其它库共享进来），canManage/autoMaterialize 是本库视角的服务端值。
 *
 * 所有凭证写操作都经本 store，成功后更新对应投影；页面不再各自持有副本。
 * 取数与失效契约见任务 43894 提案 §6.1.1。
 */
import { create } from 'zustand'
import { errorText } from '@/lib/sdk'
import type { SdkClient } from '@/lib/sdk/client.js'
import type {
  CreateCredentialParams,
  CredentialDetail,
  CredentialSummary,
  RepoCredentialSummary,
  SaveCredentialParams,
  TemporaryCredentialResult,
} from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'
import type { StoreRefreshOptions } from '@/services/store-refresh-options'

/** 凭证 store 本地的刷新选项：force 仅本 store 使用，不改共享 StoreRefreshOptions。 */
type CredentialRefreshOptions = StoreRefreshOptions & { force?: boolean }

interface RepoCredentialEntry {
  items: RepoCredentialSummary[]
  loading: boolean
  error: string | null
  loaded: boolean
}

interface CredentialState {
  /** 全局投影：credential/list() */
  credentials: CredentialSummary[]
  loading: boolean
  error: string | null
  /** 是否已完成过一次加载（成功或失败）；用于深链/刷新时判断要不要补拉。 */
  loaded: boolean
  /** 库维度投影：credential/list({ repoId }) */
  repoCredentials: Record<number, RepoCredentialEntry>
}

interface CredentialActions {
  fetchCredentials: (options?: CredentialRefreshOptions) => Promise<void>
  fetchRepoCredentials: (repoId: number, options?: CredentialRefreshOptions) => Promise<void>
  /** 删除库投影条目；不传 repoId 清整张。写操作内部使用。 */
  invalidateRepoCredentials: (repoId?: number) => void

  createCredential: (params: CreateCredentialParams) => Promise<CredentialSummary>
  saveCredential: (params: SaveCredentialParams) => Promise<CredentialDetail>
  deleteCredential: (id: number) => Promise<void>
  createTemporaryCredential: (params: {
    taskId: number
    name: string
    content: string
    contentEncoding: 'utf8' | 'base64'
  }) => Promise<TemporaryCredentialResult>

  setCredentialAutoMaterialize: (params: {
    repoId: number
    credentialId: number
    enabled: boolean
  }) => Promise<void>
  removeCredentialShare: (params: { repoId: number; credentialId: number }) => Promise<void>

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
  repoCredentials: {} as Record<number, RepoCredentialEntry>,
}

// ---------------------------------------------------------------------------
// 在途请求与连接代际
// ---------------------------------------------------------------------------

let activeClient: SdkClient | null = null
let connectionGeneration = 0
let credentialsRequestSeq = 0
let globalInFlight: Promise<void> | null = null
const repoInFlight = new Map<number, Promise<void>>()
const repoRequestSeq = new Map<number, number>()

function emptyEntry(): RepoCredentialEntry {
  return { items: [], loading: false, error: null, loaded: false }
}

/** 让在途的全局读失效：bump 序号并丢弃 in-flight，后续 fetch 会真实重拉。 */
function invalidateGlobalReads(): void {
  credentialsRequestSeq += 1
  globalInFlight = null
}

/** 让在途的库读失效：bump 序号并丢弃 in-flight。repoId 省略时作用于所有已发起的库读。 */
function invalidateRepoReads(repoId?: number): void {
  if (repoId === undefined) {
    for (const [key, value] of repoRequestSeq) repoRequestSeq.set(key, value + 1)
    repoInFlight.clear()
    return
  }
  repoRequestSeq.set(repoId, (repoRequestSeq.get(repoId) ?? 0) + 1)
  repoInFlight.delete(repoId)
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
      repoInFlight.clear()
      repoRequestSeq.clear()
      set(initialState)
    }
    return client
  }

  function resetInternal(): void {
    connectionGeneration += 1
    activeClient = getClient()
    credentialsRequestSeq = 0
    globalInFlight = null
    repoInFlight.clear()
    repoRequestSeq.clear()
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

    fetchRepoCredentials: (repoId, options) => {
      const client = syncClient()
      if (!client) {
        if (options?.throwOnError) return Promise.reject(new Error('未连接服务器'))
        return Promise.resolve()
      }
      const existing = repoInFlight.get(repoId)
      if (existing) return existing

      const generation = connectionGeneration
      const seq = (repoRequestSeq.get(repoId) ?? 0) + 1
      repoRequestSeq.set(repoId, seq)
      const commit = () =>
        generation === connectionGeneration &&
        repoRequestSeq.get(repoId) === seq &&
        options?.shouldCommit?.() !== false

      set((state) => ({
        repoCredentials: {
          ...state.repoCredentials,
          [repoId]: {
            ...(state.repoCredentials[repoId] ?? emptyEntry()),
            loading: true,
            error: null,
          },
        },
      }))

      let request: Promise<void>
      request = (async () => {
        try {
          const items = await client.credential.list({ repoId })
          if (!commit()) return
          set((state) => ({
            repoCredentials: {
              ...state.repoCredentials,
              [repoId]: { items, loading: false, error: null, loaded: true },
            },
          }))
        } catch (error) {
          if (!commit()) {
            if (options?.throwOnError) throw error
            return
          }
          set((state) => ({
            repoCredentials: {
              ...state.repoCredentials,
              [repoId]: {
                ...(state.repoCredentials[repoId] ?? emptyEntry()),
                loading: false,
                error: errorText(error),
                loaded: true,
              },
            },
          }))
          if (options?.throwOnError) throw error
        }
      })().finally(() => {
        if (repoInFlight.get(repoId) === request) repoInFlight.delete(repoId)
      })
      repoInFlight.set(repoId, request)
      return request
    },

    invalidateRepoCredentials: (repoId) => {
      // 失效在途库读，避免旧响应在条目被清后写回。
      invalidateRepoReads(repoId)
      set((state) => {
        if (repoId === undefined) return { repoCredentials: {} }
        if (!(repoId in state.repoCredentials)) return {}
        const next = { ...state.repoCredentials }
        delete next[repoId]
        return { repoCredentials: next }
      })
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
      if (params.repoId !== undefined && params.repoId !== null)
        get().invalidateRepoCredentials(params.repoId)
      return created
    },

    saveCredential: async (params) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      const detail = await client.credential.save(params)
      set((state) => {
        if (!state.loaded) return { loading: false }
        const exists = state.credentials.some((item) => item.id === detail.id)
        return {
          loading: false,
          credentials: exists
            ? state.credentials.map((item) => (item.id === detail.id ? detail : item))
            : [detail, ...state.credentials],
        }
      })
      invalidateGlobalReads()
      // 归属/共享可能跨库变化，不猜测：清整张库投影，下次挂载重拉。
      get().invalidateRepoCredentials()
      return detail
    },

    deleteCredential: async (id) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      await client.credential.delete({ id })
      // 让在途的全局/库读失效，避免删掉的项被旧响应写回。
      invalidateGlobalReads()
      invalidateRepoReads()
      set((state) => {
        const repoCredentials: Record<number, RepoCredentialEntry> = {}
        for (const [key, entry] of Object.entries(state.repoCredentials)) {
          repoCredentials[Number(key)] = {
            ...entry,
            loading: false,
            items: entry.items.filter((item) => item.id !== id),
          }
        }
        return {
          loading: false,
          credentials: state.credentials.filter((item) => item.id !== id),
          repoCredentials,
        }
      })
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

    setCredentialAutoMaterialize: async (params) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      await client.repo.setCredentialAutoMaterialize(params)
      // 丢弃写前发起的在途库读，避免旧数据覆盖本次 patch。
      invalidateRepoReads(params.repoId)
      set((state) => {
        const entry = state.repoCredentials[params.repoId]
        if (!entry) return {}
        return {
          repoCredentials: {
            ...state.repoCredentials,
            [params.repoId]: {
              ...entry,
              loading: false,
              items: entry.items.map((item) =>
                item.id === params.credentialId
                  ? { ...item, autoMaterialize: params.enabled }
                  : item,
              ),
            },
          },
        }
      })
    },

    removeCredentialShare: async (params) => {
      const client = syncClient()
      if (!client) throw new Error('未连接服务器')
      await client.repo.removeCredentialShare(params)
      // 丢弃写前发起的在途库读，避免旧数据覆盖本次移除。
      invalidateRepoReads(params.repoId)
      set((state) => {
        const entry = state.repoCredentials[params.repoId]
        if (!entry) return {}
        return {
          repoCredentials: {
            ...state.repoCredentials,
            [params.repoId]: {
              ...entry,
              loading: false,
              items: entry.items.filter((item) => item.id !== params.credentialId),
            },
          },
        }
      })
    },

    reset: resetInternal,
    clearError: () => set({ error: null }),
  }
})
