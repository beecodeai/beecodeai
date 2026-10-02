import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuditEvent, AuditListResponse } from '@/lib/schemas/audit-api'
import { SdkError } from '@/lib/sdk/errors'

const list = vi.fn()
const methods = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ audit: { list, methods } }),
}))

import {
  buildListParams,
  defaultFilters,
  resolveTimeRange,
  useAuditStore,
} from '@/services/audit-store'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date(2026, 9, 2, 15, 30, 0).getTime()
const TODAY_START = new Date(2026, 9, 2).getTime()

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 1,
    createdAt: TODAY_START + 1000,
    actorType: 'human',
    actorUserId: 1,
    actorAgentId: null,
    actorTaskId: null,
    actorName: '张三',
    action: 'repo/create',
    targetType: 'repo',
    targetId: '5',
    targetName: '我的任务',
    outcome: 'success',
    errorCode: null,
    errorMessage: null,
    sourceIp: null,
    before: null,
    after: null,
    requestId: null,
    ...overrides,
  }
}

function response(overrides: Partial<AuditListResponse> = {}): AuditListResponse {
  return { items: [event()], nextCursor: null, hasMore: false, total: 1, ...overrides }
}

afterEach(() => {
  list.mockReset()
  methods.mockReset()
  useAuditStore.getState().reset()
})

describe('resolveTimeRange', () => {
  it('resolves presets to [startOfToday, ...) and custom to an exclusive next-day bound', () => {
    expect(resolveTimeRange('today', null, null, NOW)).toEqual({ from: TODAY_START, to: null })
    expect(resolveTimeRange('last7d', null, null, NOW)).toEqual({
      from: TODAY_START - 6 * DAY,
      to: null,
    })
    expect(resolveTimeRange('last30d', null, null, NOW)).toEqual({
      from: TODAY_START - 29 * DAY,
      to: null,
    })
    expect(
      resolveTimeRange(
        'custom',
        new Date(2026, 9, 1, 18).getTime(),
        new Date(2026, 9, 2, 3).getTime(),
      ),
    ).toEqual({ from: new Date(2026, 9, 1).getTime(), to: new Date(2026, 9, 3).getTime() })
  })
})

describe('buildListParams', () => {
  it('drops default empty fields and keeps the applied filters and cursor', () => {
    const filters = {
      ...defaultFilters(NOW),
      action: 'repo/create',
      actorAgentId: 7,
      targetId: '5',
    }
    expect(buildListParams(filters)).toEqual({
      from: TODAY_START - 6 * DAY,
      action: 'repo/create',
      actorAgentId: 7,
      targetId: '5',
    })
    expect(buildListParams(filters, 'cursor-1')).toMatchObject({ cursor: 'cursor-1' })
  })
})

describe('audit store loading', () => {
  it('loads the first page with the default filters', async () => {
    list.mockResolvedValueOnce(response({ total: 12 }))
    await useAuditStore.getState().load()

    const state = useAuditStore.getState()
    expect(list).toHaveBeenCalledTimes(1)
    expect(list.mock.calls[0][0]).toMatchObject({ from: expect.any(Number) })
    expect(list.mock.calls[0][0]).not.toHaveProperty('cursor')
    expect(state).toMatchObject({ status: 'ready', total: 12, hasMore: false })
    expect(state.items).toHaveLength(1)
  })

  it('appends the next page and reuses the same frozen filters', async () => {
    list
      .mockResolvedValueOnce(response({ hasMore: true, nextCursor: 'c1', total: 30 }))
      .mockResolvedValueOnce(
        response({ items: [event({ id: 2 })], nextCursor: null, hasMore: false, total: null }),
      )
    await useAuditStore.getState().load()
    const firstParams = list.mock.calls[0][0]
    await useAuditStore.getState().loadMore()

    const state = useAuditStore.getState()
    expect(state.items.map((row) => row.id)).toEqual([1, 2])
    expect(state.hasMore).toBe(false)
    // total 仅首查有值，翻页响应为 null 时不覆盖
    expect(state.total).toBe(30)
    expect(list.mock.calls[1][0]).toMatchObject({ ...firstParams, cursor: 'c1' })
  })

  it('does nothing on loadMore when there is no more page', async () => {
    list.mockResolvedValueOnce(response({ hasMore: false }))
    await useAuditStore.getState().load()
    await useAuditStore.getState().loadMore()
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('keeps loaded rows and reports an inline error when loadMore fails', async () => {
    list
      .mockResolvedValueOnce(response({ hasMore: true, nextCursor: 'c1' }))
      .mockRejectedValueOnce(new Error('网络超时'))
    await useAuditStore.getState().load()
    await useAuditStore.getState().loadMore()

    expect(useAuditStore.getState()).toMatchObject({
      status: 'ready',
      loadingMore: false,
      loadMoreError: '网络超时',
    })
    expect(useAuditStore.getState().items).toHaveLength(1)
  })

  it('surfaces the server error code on a first-page failure', async () => {
    list.mockRejectedValueOnce(
      new SdkError('Superadmin permission is required', 403, 'PermissionDenied'),
    )
    await useAuditStore.getState().load()

    expect(useAuditStore.getState()).toMatchObject({
      status: 'error',
      errorCode: 'PermissionDenied',
      items: [],
    })
  })

  it('drops a stale first page that resolves after a newer load', async () => {
    let resolveOld!: (value: AuditListResponse) => void
    let resolveNew!: (value: AuditListResponse) => void
    list
      .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveNew = resolve)))

    const oldLoad = useAuditStore.getState().load()
    const newLoad = useAuditStore.getState().load()
    resolveNew(response({ items: [event({ id: 9 })], total: 1 }))
    await newLoad
    resolveOld(response({ items: [event({ id: 1 })], total: 1 }))
    await oldLoad

    expect(useAuditStore.getState().items.map((row) => row.id)).toEqual([9])
  })

  it('loads the audit catalog once and exposes it to the filter', async () => {
    methods.mockResolvedValueOnce({
      actions: [{ method: 'repo/create', domain: 'repo', targetType: 'repo' }],
      targetTypes: ['repo'],
    })
    await useAuditStore.getState().loadCatalog()

    expect(methods).toHaveBeenCalledTimes(1)
    expect(useAuditStore.getState()).toMatchObject({
      catalogStatus: 'ready',
      catalog: { targetTypes: ['repo'] },
    })
    await useAuditStore.getState().loadCatalog()
    expect(methods).toHaveBeenCalledTimes(1)
  })

  it('reports a catalog load error and allows retry', async () => {
    methods.mockRejectedValueOnce(new Error('网络超时'))
    await useAuditStore.getState().loadCatalog()
    expect(useAuditStore.getState()).toMatchObject({
      catalogStatus: 'error',
      catalogError: '网络超时',
    })

    methods.mockResolvedValueOnce({ actions: [], targetTypes: [] })
    await useAuditStore.getState().loadCatalog()
    expect(useAuditStore.getState().catalogStatus).toBe('ready')
  })

  it('applies and resets filters by reloading', async () => {
    list.mockResolvedValue(response())
    await useAuditStore.getState().applyFilters({
      ...defaultFilters(NOW),
      action: 'auth/login',
      timePreset: 'today',
      from: TODAY_START,
    })
    expect(list.mock.calls[0][0]).toMatchObject({ action: 'auth/login', from: TODAY_START })

    await useAuditStore.getState().resetFilters()
    const reset = useAuditStore.getState().filters
    expect(reset).toMatchObject({ timePreset: 'last7d', action: null, actorUserId: null })
    expect(list.mock.calls[1][0]).not.toHaveProperty('action')
  })
})
