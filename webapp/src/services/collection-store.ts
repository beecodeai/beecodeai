/**
 * Collection Store — API-backed 内存缓存
 *
 * Collection 数据由 Server 持久化并作为中心事实，本 store 作为前端缓存。
 * 通过 SDK client.collection.* 读写，启动时调用 fetchCollections() 同步。
 * activeCollectionId 持久化到 localStorage。
 */
import { create } from 'zustand'
import { ENTITY_ID_STORAGE_VERSION } from '@/constants/config.js'
import type { CollectionResponse } from '@/lib/schemas/collections-api.js'
import { getClient } from '@/services/agent-client.js'
import type { StoreRefreshOptions } from '@/services/store-refresh-options.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface CollectionConfig {
  id: number
  name: string
  repoIds: number[]
  order: number
  createdAt: number
  updatedAt: number
}

interface CollectionState {
  collections: CollectionConfig[]
  activeCollectionId: number
  loading: boolean
  error: string | null
}

interface CollectionActions {
  fetchCollections: (options?: StoreRefreshOptions) => Promise<void>
  addCollection: (data: { name: string; repoIds?: number[] }) => Promise<CollectionConfig>
  updateCollection: (
    id: number,
    updates: { name?: string; repoIds?: number[]; order?: number },
  ) => Promise<void>
  removeCollection: (id: number) => Promise<void>
  setActiveCollection: (id: number) => void
  resetSelection: () => void
  getActiveCollection: () => CollectionConfig | undefined
  isDefaultCollection: (id: number) => boolean
  getCollectionTaskCount: (
    collectionId: number,
    tasks: Record<
      string,
      {
        repoId: number
        status: string
        createdByUserId?: number | null
        ownerUserId?: number | null
        watching?: boolean
      }
    >,
    mineUserId?: number,
  ) => number
  clearError: () => void
}

export type CollectionStore = CollectionState & CollectionActions

// ---------------------------------------------------------------------------
// 虚拟默认清单
// ---------------------------------------------------------------------------

/** 默认"全部任务"清单 ID（使用负数避免与后端 ID 冲突） */
export const DEFAULT_COLLECTION_ID = -1

/** 默认"全部任务"清单名称 */
export const DEFAULT_COLLECTION_NAME = '全部任务'

/** 特殊"我的任务"清单 ID（负数，虚拟项）。 */
export const MINE_COLLECTION_ID = -2

/** 特殊"我的任务"清单名称。 */
export const MINE_COLLECTION_NAME = '我的任务'

/** 虚拟清单（我的任务 / 全部任务）：不可编辑、不可删除。 */
export function isVirtualCollectionId(id: number): boolean {
  return id === MINE_COLLECTION_ID || id === DEFAULT_COLLECTION_ID
}

/** 创建虚拟默认清单配置 */
function createDefaultCollection(): CollectionConfig {
  return {
    id: DEFAULT_COLLECTION_ID,
    name: DEFAULT_COLLECTION_NAME,
    repoIds: [], // 空数组表示匹配所有任务
    order: 0,
    createdAt: 0,
    updatedAt: 0,
  }
}

function createMineCollection(): CollectionConfig {
  return {
    id: MINE_COLLECTION_ID,
    name: MINE_COLLECTION_NAME,
    repoIds: [],
    order: -1,
    createdAt: 0,
    updatedAt: 0,
  }
}

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

function fromApi(r: CollectionResponse): CollectionConfig {
  return {
    id: r.id,
    name: r.name,
    repoIds: r.repoIds,
    order: r.order,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }
}

// ---------------------------------------------------------------------------
// localStorage 持久化
// ---------------------------------------------------------------------------

const ACTIVE_COLLECTION_KEY = `beecodeai:activeCollectionId:${ENTITY_ID_STORAGE_VERSION}`

function loadActiveCollectionId(): number {
  try {
    const stored = localStorage.getItem(ACTIVE_COLLECTION_KEY)
    if (stored) {
      const id = parseInt(stored, 10)
      // 允许负数虚拟清单（我的任务 / 全部任务）。
      if (!Number.isNaN(id) && id !== 0) return id
    }
  } catch {
    // ignore
  }
  return MINE_COLLECTION_ID // 默认进入「我的任务」
}

function saveActiveCollectionId(id: number): void {
  try {
    localStorage.setItem(ACTIVE_COLLECTION_KEY, String(id))
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Store 实现
// ---------------------------------------------------------------------------

export const useCollectionStore = create<CollectionState & CollectionActions>((set, get) => ({
  collections: [],
  activeCollectionId: loadActiveCollectionId(),
  loading: false,
  error: null,

  fetchCollections: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接 Server')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const list = await client.collection.list()
      const collections = list.map(fromApi)

      // 虚拟清单（全部任务/我的任务）纯前端：保留服务端返回的真实清单，再追加虚拟项
      const filteredCollections = collections.filter((c) => c.id > 0)
      const mineCollection = createMineCollection()
      const defaultCollection = createDefaultCollection()

      // 我的任务 → 全部任务 → 自定义清单；我的任务 order=-1 保证在最前。
      const sortedCollections = [mineCollection, defaultCollection, ...filteredCollections].sort(
        (a, b) => a.order - b.order,
      )

      // 兼容性处理：检查当前 activeCollectionId 是否有对应的 collection
      // 如果没有（例如已删除或属于其他账号），自动切换到默认清单
      const currentState = get()
      const currentActiveId = currentState.activeCollectionId
      const hasCollection = sortedCollections.some((c) => c.id === currentActiveId)

      if (options?.shouldCommit?.() === false) return
      if (!hasCollection) {
        set({
          collections: sortedCollections,
          activeCollectionId: DEFAULT_COLLECTION_ID,
          loading: false,
        })
      } else {
        set({ collections: sortedCollections, loading: false })
      }
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : '加载失败'
      if (options?.shouldCommit?.() !== false) set({ error: message, loading: false })
      if (options?.throwOnError) throw e
    }
  },

  addCollection: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await client.collection.create({
      name: data.name,
      repoIds: data.repoIds,
    })
    const config = fromApi(res)

    // 确保新添加的清单不会使用默认清单 ID
    if (config.id === DEFAULT_COLLECTION_ID) {
      throw new Error('清单 ID 冲突')
    }

    set((s) => ({
      collections: [...s.collections, config].sort((a, b) => a.order - b.order),
    }))
    return config
  },

  updateCollection: async (id, updates) => {
    // 虚拟清单不支持修改
    if (isVirtualCollectionId(id)) {
      throw new Error('虚拟清单不支持修改')
    }

    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    const res = await client.collection.update({
      id,
      name: updates.name,
      repoIds: updates.repoIds,
      order: updates.order,
    })
    const config = fromApi(res)
    set((s) => ({
      collections: s.collections.map((c) => (c.id === id ? config : c)),
    }))
  },

  removeCollection: async (id) => {
    // 虚拟清单不支持删除
    if (isVirtualCollectionId(id)) {
      throw new Error('虚拟清单不支持删除')
    }

    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    await client.collection.delete({ id })
    set((s) => ({
      collections: s.collections.filter((c) => c.id !== id),
      // 如果删除的是当前激活的清单，切换到默认清单
      activeCollectionId:
        s.activeCollectionId === id ? DEFAULT_COLLECTION_ID : s.activeCollectionId,
    }))
  },

  setActiveCollection: (id) => {
    saveActiveCollectionId(id)
    set({ activeCollectionId: id })
  },

  // 账号级清理：换账号/会话失效时同时清持久化，避免残留上一个账号的清单 id。
  resetSelection: () => {
    try {
      localStorage.removeItem(ACTIVE_COLLECTION_KEY)
    } catch {
      // ignore
    }
    set({ activeCollectionId: MINE_COLLECTION_ID })
  },

  getActiveCollection: () => {
    const state = get()
    return state.collections.find((c) => c.id === state.activeCollectionId)
  },

  isDefaultCollection: (id) => {
    return id === DEFAULT_COLLECTION_ID
  },

  getCollectionTaskCount: (collectionId, tasks, mineUserId) => {
    const collection = get().collections.find((c) => c.id === collectionId)
    if (!collection) return 0

    if (collectionId === MINE_COLLECTION_ID) {
      if (mineUserId === undefined) return 0
      return Object.values(tasks).filter(
        (t) =>
          t.status === 'open' &&
          (t.createdByUserId === mineUserId || t.ownerUserId === mineUserId || t.watching === true),
      ).length
    }

    // 虚拟默认清单（repoIds 为空）：计算所有 open 任务
    if (collectionId === DEFAULT_COLLECTION_ID || collection.repoIds.length === 0) {
      return Object.values(tasks).filter((t) => t.status === 'open').length
    }

    // 其他清单：计算 repoIds 匹配的 open 任务
    return Object.values(tasks).filter(
      (t) => t.status === 'open' && collection.repoIds.includes(t.repoId),
    ).length
  },

  clearError: () => set({ error: null }),
}))
