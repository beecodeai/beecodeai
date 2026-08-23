import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SearchStatusResponse } from '@/lib/schemas/search-api'

const status = vi.fn()
const rebuild = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ search: { status, rebuild } }),
}))

import { useSearchManagementStore } from '@/services/search-management-store'

function response(state: SearchStatusResponse['state'] = 'normal'): SearchStatusResponse {
  return {
    state,
    meilisearch: { available: true, version: '1.53.1', activeIndex: true, documentCount: 123 },
    outbox: { pendingDocuments: 0, oldestPendingAt: null, failedDocuments: 0, lastError: null },
    rebuild: null,
  }
}

afterEach(() => {
  status.mockReset()
  rebuild.mockReset()
  useSearchManagementStore.getState().reset()
})

describe('search management status', () => {
  it('ignores an older refresh that finishes after a newer refresh', async () => {
    let resolveOld!: (value: SearchStatusResponse) => void
    let resolveCurrent!: (value: SearchStatusResponse) => void
    status
      .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveCurrent = resolve)))

    const oldRefresh = useSearchManagementStore.getState().refresh()
    const currentRefresh = useSearchManagementStore.getState().refresh()
    resolveCurrent(response('degraded'))
    await currentRefresh
    resolveOld(response('normal'))
    await oldRefresh

    expect(useSearchManagementStore.getState()).toMatchObject({
      status: response('degraded'),
      loading: false,
      error: null,
    })
  })

  it('keeps the last status visible when a refresh fails', async () => {
    status.mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error('网络超时'))
    await useSearchManagementStore.getState().refresh()
    await useSearchManagementStore.getState().refresh()

    expect(useSearchManagementStore.getState()).toMatchObject({
      status: response(),
      loading: false,
      error: '网络超时',
    })
  })
})

describe('search rebuild', () => {
  it('submits one rebuild and refreshes the displayed status', async () => {
    const queued = {
      id: 7,
      status: 'queued' as const,
      phase: null,
      totalTasks: 0,
      processedTasks: 0,
      indexedDocuments: 0,
      createdAt: 10,
      updatedAt: 10,
      startedAt: null,
      finishedAt: null,
      lastError: null,
    }
    rebuild.mockResolvedValueOnce(queued)
    status.mockResolvedValueOnce({ ...response('rebuilding'), rebuild: queued })

    await useSearchManagementStore.getState().requestRebuild()

    expect(rebuild).toHaveBeenCalledTimes(1)
    expect(status).toHaveBeenCalledTimes(1)
    expect(useSearchManagementStore.getState()).toMatchObject({
      status: { state: 'rebuilding', rebuild: queued },
      rebuilding: false,
      rebuildError: null,
    })
  })
})
