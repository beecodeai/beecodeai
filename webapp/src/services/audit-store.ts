import { create } from 'zustand'
import type {
  AuditEvent,
  AuditListParams,
  AuditMethodsResponse,
  AuditOutcome,
} from '@/lib/schemas/audit-api'
import { isSdkError } from '@/lib/sdk/errors'
import { getClient } from '@/services/agent-client'

export type AuditTimePreset = 'today' | 'last7d' | 'last30d' | 'custom'

export interface AuditFilters {
  timePreset: AuditTimePreset
  /** 已解析并冻结的毫秒时间戳；from 含、to 不含。翻页必须复用同一组值。 */
  from: number | null
  to: number | null
  actorUserId: number | null
  actorAgentId: number | null
  action: string | null
  targetType: string | null
  targetId: string | null
  outcome: AuditOutcome | null
}

const DAY_MS = 24 * 60 * 60 * 1000

function startOfDay(value: number): number {
  const date = new Date(value)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * 把时间预设解析成固定的 [from, to)：from 含、to 不含。
 * 自定义结束日按「次日 00:00」转成不含上界，保证用户选的结束日当天被包含。
 */
export function resolveTimeRange(
  preset: AuditTimePreset,
  customFrom?: number | null,
  customTo?: number | null,
  now: number = Date.now(),
): { from: number | null; to: number | null } {
  if (preset === 'custom') {
    return {
      from: customFrom == null ? null : startOfDay(customFrom),
      to: customTo == null ? null : startOfDay(customTo) + DAY_MS,
    }
  }
  const start = startOfDay(now)
  if (preset === 'today') return { from: start, to: null }
  if (preset === 'last30d') return { from: start - 29 * DAY_MS, to: null }
  return { from: start - 6 * DAY_MS, to: null }
}

export function defaultFilters(now: number = Date.now()): AuditFilters {
  const { from, to } = resolveTimeRange('last7d', null, null, now)
  return {
    timePreset: 'last7d',
    from,
    to,
    actorUserId: null,
    actorAgentId: null,
    action: null,
    targetType: null,
    targetId: null,
    outcome: null,
  }
}

/** 是否仍是默认筛选：仅用来区分「暂无审计记录」与「筛选无结果」。 */
export function isDefaultFilters(filters: AuditFilters): boolean {
  return (
    filters.timePreset === 'last7d' &&
    filters.actorUserId === null &&
    filters.actorAgentId === null &&
    filters.action === null &&
    filters.targetType === null &&
    filters.targetId === null &&
    filters.outcome === null
  )
}

export function buildListParams(filters: AuditFilters, cursor?: string): AuditListParams {
  const params: AuditListParams = {}
  if (filters.from !== null) params.from = filters.from
  if (filters.to !== null) params.to = filters.to
  if (filters.actorUserId !== null) params.actorUserId = filters.actorUserId
  if (filters.actorAgentId !== null) params.actorAgentId = filters.actorAgentId
  if (filters.action !== null) params.action = filters.action
  if (filters.targetType !== null) params.targetType = filters.targetType
  if (filters.targetId !== null) params.targetId = filters.targetId
  if (filters.outcome !== null) params.outcome = filters.outcome
  if (cursor !== undefined) params.cursor = cursor
  return params
}

function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function toErrorCode(error: unknown): string | null {
  return isSdkError(error) ? error.code : null
}

interface AuditState {
  filters: AuditFilters
  items: AuditEvent[]
  nextCursor: string | null
  hasMore: boolean
  total: number | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
  /** 首查错误的服务端 code；PermissionDenied 时页面渲染无权限态。 */
  errorCode: string | null
  loadingMore: boolean
  loadMoreError: string | null
  /** 动作/对象类型筛选目录（audit/methods）；服务端 AUDITED_METHODS 是唯一真源。 */
  catalog: AuditMethodsResponse | null
  catalogStatus: 'idle' | 'loading' | 'ready' | 'error'
  catalogError: string | null
  load: () => Promise<void>
  loadMore: () => Promise<void>
  loadCatalog: () => Promise<void>
  applyFilters: (filters: AuditFilters) => Promise<void>
  resetFilters: () => Promise<void>
  reset: () => void
}

function initialState() {
  return {
    filters: defaultFilters(),
    items: [] as AuditEvent[],
    nextCursor: null as string | null,
    hasMore: false,
    total: null as number | null,
    status: 'idle' as const,
    error: null as string | null,
    errorCode: null as string | null,
    loadingMore: false,
    loadMoreError: null as string | null,
    catalog: null as AuditMethodsResponse | null,
    catalogStatus: 'idle' as const,
    catalogError: null as string | null,
  }
}

export const useAuditStore = create<AuditState>()((set, get) => {
  // 请求代次：筛选变化/重置后，旧的首查或翻页响应一律丢弃。
  let requestId = 0

  return {
    ...initialState(),
    load: async () => {
      const rid = ++requestId
      set({
        status: 'loading',
        error: null,
        errorCode: null,
        loadingMore: false,
        loadMoreError: null,
      })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const result = await client.audit.list(buildListParams(get().filters))
        if (rid !== requestId) return
        set({
          items: result.items,
          nextCursor: result.nextCursor,
          hasMore: result.hasMore,
          total: result.total,
          status: 'ready',
          error: null,
          errorCode: null,
        })
      } catch (error) {
        if (rid !== requestId) return
        set({
          items: [],
          nextCursor: null,
          hasMore: false,
          total: null,
          status: 'error',
          error: message(error, '加载审计日志失败'),
          errorCode: toErrorCode(error),
        })
      }
    },
    loadMore: async () => {
      const { nextCursor, hasMore, status, loadingMore } = get()
      if (!hasMore || nextCursor === null || status === 'loading' || loadingMore) return
      const rid = requestId
      set({ loadingMore: true, loadMoreError: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const result = await client.audit.list(buildListParams(get().filters, nextCursor))
        if (rid !== requestId) return
        set((state) => ({
          items: [...state.items, ...result.items],
          nextCursor: result.nextCursor,
          hasMore: result.hasMore,
          loadingMore: false,
        }))
      } catch (error) {
        if (rid !== requestId) return
        set({ loadingMore: false, loadMoreError: message(error, '加载更多失败') })
      }
    },
    loadCatalog: async () => {
      const { catalogStatus } = get()
      if (catalogStatus === 'loading' || catalogStatus === 'ready') return
      set({ catalogStatus: 'loading', catalogError: null })
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const result = await client.audit.methods()
        set({ catalog: result, catalogStatus: 'ready', catalogError: null })
      } catch (error) {
        set({ catalogStatus: 'error', catalogError: message(error, '加载筛选选项失败') })
      }
    },
    applyFilters: async (filters) => {
      set({ filters })
      await get().load()
    },
    resetFilters: async () => {
      set({ filters: defaultFilters() })
      await get().load()
    },
    reset: () => {
      requestId += 1
      set(initialState())
    },
  }
})
