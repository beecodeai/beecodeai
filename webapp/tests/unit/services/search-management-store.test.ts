import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  SearchStatusResponse,
  ServerConfigListResponse,
  ServerConfigUpdateResponse,
} from '@/lib/schemas/search-api'

const status = vi.fn()
const rebuild = vi.fn()
const config = vi.fn()
const updateConfig = vi.fn()
const calls: string[] = []

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ search: { status, rebuild, config, updateConfig } }),
}))

import { useSearchManagementStore } from '@/services/search-management-store'

function response(state: SearchStatusResponse['state'] = 'normal'): SearchStatusResponse {
  return {
    state,
    meilisearch: {
      available: true,
      version: '1.53.1',
      activeIndex: true,
      documentCount: 123,
      indexName: 'tasks',
      configError: null,
    },
    outbox: { pendingDocuments: 0, oldestPendingAt: null, failedDocuments: 0, lastError: null },
    rebuild: null,
    rebuildProgress: null,
  }
}

function configResponse(indexName = 'tasks'): ServerConfigListResponse {
  return {
    issuer: 'https://center.example.test',
    items: [
      {
        key: 'BEECODEAI_SERVER_MEILISEARCH_URL',
        label: '服务地址',
        kind: 'plain',
        source: 'database',
        value: 'http://127.0.0.1:7700',
        inheritedValue: '',
      },
      {
        key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY',
        label: '访问密钥',
        kind: 'secret',
        source: 'database',
        value: 'database-secret',
        inheritedValue: '',
      },
      {
        key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX',
        label: '索引名称',
        kind: 'plain',
        source: 'database',
        value: indexName,
        inheritedValue: 'tasks',
      },
    ],
  }
}

afterEach(() => {
  status.mockReset()
  rebuild.mockReset()
  config.mockReset()
  updateConfig.mockReset()
  calls.length = 0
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

  it('does not let a config load cancel a pending status refresh', async () => {
    let resolveStatus!: (value: SearchStatusResponse) => void
    status.mockReturnValueOnce(new Promise((resolve) => (resolveStatus = resolve)))
    config.mockResolvedValueOnce(configResponse())

    const pending = useSearchManagementStore.getState().refresh()
    await useSearchManagementStore.getState().loadConfig()
    resolveStatus(response('degraded'))
    await pending

    expect(useSearchManagementStore.getState()).toMatchObject({
      status: response('degraded'),
      loading: false,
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

describe('remote configuration', () => {
  it('reads the configuration without touching search status', async () => {
    config.mockResolvedValueOnce(configResponse())

    await useSearchManagementStore.getState().loadConfig()

    expect(useSearchManagementStore.getState()).toMatchObject({
      config: configResponse(),
      configLoading: false,
      configError: null,
    })
    expect(status).not.toHaveBeenCalled()
  })

  it('submits the update, then re-reads configuration and status in order', async () => {
    const receipts: ServerConfigUpdateResponse = {
      items: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', updatedAt: 42 }],
    }
    updateConfig.mockImplementationOnce(async () => {
      calls.push('update')
      return receipts
    })
    config.mockImplementationOnce(async () => {
      calls.push('config')
      return configResponse('tasks_staging')
    })
    status.mockImplementationOnce(async () => {
      calls.push('status')
      return response()
    })

    const ok = await useSearchManagementStore
      .getState()
      .saveConfig([{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' }])

    expect(ok).toBe(true)
    expect(calls).toEqual(['update', 'config', 'status'])
    expect(updateConfig).toHaveBeenCalledWith([
      { key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks_staging' },
    ])
    expect(useSearchManagementStore.getState()).toMatchObject({
      config: configResponse('tasks_staging'),
      savingConfig: false,
      saveConfigError: null,
      saveNotice: null,
    })
  })

  it('reports a clear that had nothing to clear instead of pretending it worked', async () => {
    updateConfig.mockResolvedValueOnce({
      items: [{ key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', cleared: false }],
    })
    config.mockResolvedValueOnce(configResponse())
    status.mockResolvedValueOnce(response())

    const ok = await useSearchManagementStore
      .getState()
      .saveConfig([{ key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', clear: true }])

    expect(ok).toBe(true)
    expect(useSearchManagementStore.getState().saveNotice).toBe(
      '部分项本来就没有自定义值，无需清除。',
    )
  })

  it('keeps the last configuration visible when saving fails', async () => {
    config.mockResolvedValueOnce(configResponse())
    await useSearchManagementStore.getState().loadConfig()
    updateConfig.mockRejectedValueOnce(
      new Error('InvalidParams: BEECODEAI_SERVER_MEILISEARCH_INDEX'),
    )

    const ok = await useSearchManagementStore
      .getState()
      .saveConfig([{ key: 'BEECODEAI_SERVER_MEILISEARCH_INDEX', value: 'tasks/staging' }])

    expect(ok).toBe(false)
    expect(useSearchManagementStore.getState()).toMatchObject({
      config: configResponse(),
      savingConfig: false,
      saveConfigError: 'InvalidParams: BEECODEAI_SERVER_MEILISEARCH_INDEX',
    })
    expect(status).not.toHaveBeenCalled()
  })
})
