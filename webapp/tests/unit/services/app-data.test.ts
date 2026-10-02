import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fetchComputers: vi.fn(),
  fetchAgents: vi.fn(),
  fetchEligibleAgents: vi.fn(),
  fetchRepos: vi.fn(),
  fetchCollections: vi.fn(),
  fetchProviders: vi.fn(),
  fetchUsers: vi.fn(),
  refreshTaskLists: vi.fn(),
  fetchLatestSessionSummaries: vi.fn(),
  loadTask: vi.fn(),
  openTaskIds: [1, 2],
  openDetailTaskId: null as number | null,
  eventLogs: {} as Record<string, unknown[]>,
  resetStore: vi.fn(),
  resetSelection: vi.fn(),
  visibleData: 'empty',
}))

vi.mock('@/services/computer-store.js', () => ({
  useComputerStore: {
    getState: () => ({ fetchComputers: mocks.fetchComputers, reset: mocks.resetStore }),
    getInitialState: () => ({ store: 'computer' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/agent-store.js', () => ({
  useAgentStore: {
    getState: () => ({
      fetchAgents: mocks.fetchAgents,
      fetchEligibleAgents: mocks.fetchEligibleAgents,
    }),
    getInitialState: () => ({ store: 'agent' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/repo-store.js', () => ({
  useRepoStore: {
    getState: () => ({ fetchRepos: mocks.fetchRepos }),
    getInitialState: () => ({ store: 'repo' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/collection-store.js', () => ({
  DEFAULT_COLLECTION_ID: 1,
  MINE_COLLECTION_ID: -2,
  useCollectionStore: {
    getState: () => ({
      collections: [{ id: 1, repoIds: [] }],
      activeCollectionId: 1,
      fetchCollections: mocks.fetchCollections,
      resetSelection: mocks.resetSelection,
    }),
    getInitialState: () => ({ store: 'collection' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/provider-store.js', () => ({
  useProviderStore: {
    getState: () => ({ fetchProviders: mocks.fetchProviders }),
    getInitialState: () => ({ store: 'provider' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/user-store.js', () => ({
  useUserStore: {
    getState: () => ({ fetchUsers: mocks.fetchUsers }),
    getInitialState: () => ({ store: 'user' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/usage-store.js', () => ({
  useUsageStore: {
    getState: () => ({}),
    getInitialState: () => ({ store: 'usage' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/model-performance-store.js', () => ({
  useModelPerformanceStore: {
    getState: () => ({}),
    getInitialState: () => ({ store: 'performance' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/session-store.js', () => ({
  useSessionStore: {
    getState: () => ({ fetchLatestSessionSummaries: mocks.fetchLatestSessionSummaries }),
    getInitialState: () => ({ store: 'session' }),
    setState: mocks.resetStore,
  },
}))
vi.mock('@/services/task-store.js', () => ({
  useTaskStore: {
    getState: () => ({
      openTaskIds: mocks.openTaskIds,
      openDetailTaskId: mocks.openDetailTaskId,
      eventLogs: mocks.eventLogs,
      refreshTaskLists: mocks.refreshTaskLists,
      loadTask: mocks.loadTask,
    }),
    getInitialState: () => ({ store: 'task' }),
    setState: mocks.resetStore,
  },
}))

import { clearAppData, refreshAppData } from '@/services/app-data'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.eventLogs = {}
  mocks.openDetailTaskId = null
  mocks.visibleData = 'empty'
  mocks.resetStore.mockImplementation(() => {
    mocks.visibleData = 'empty'
  })
  for (const mock of Object.values(mocks).filter(
    (value): value is ReturnType<typeof vi.fn> =>
      typeof value === 'function' && 'mockResolvedValue' in value,
  ))
    mock.mockResolvedValue(undefined)
})

describe('global App data refresh', () => {
  it('coalesces concurrent bounded refresh requests', async () => {
    let finishComputers: () => void = () => undefined
    mocks.fetchComputers.mockReturnValue(
      new Promise<void>((resolve) => {
        finishComputers = resolve
      }),
    )
    const first = refreshAppData()
    const second = refreshAppData()
    expect(second).toBe(first)
    expect(mocks.fetchComputers).toHaveBeenCalledOnce()
    finishComputers()
    await first
    expect(mocks.refreshTaskLists).toHaveBeenCalledWith(
      expect.objectContaining({ throwOnError: true }),
    )
    expect(mocks.fetchLatestSessionSummaries).toHaveBeenCalledWith(
      [1, 2],
      expect.objectContaining({ throwOnError: true }),
    )
  })

  it('does not load open Task events during startup', async () => {
    await refreshAppData()
    expect(mocks.loadTask).not.toHaveBeenCalled()
  })

  it('never reloads Task events in bulk, even for previously opened Tasks', async () => {
    mocks.eventLogs = { 7: [] }
    await refreshAppData()
    expect(mocks.loadTask).not.toHaveBeenCalled()
  })

  it('reloads only the currently open Task detail after a reconnect refresh', async () => {
    mocks.openDetailTaskId = 7
    await refreshAppData()
    expect(mocks.loadTask).toHaveBeenCalledOnce()
    expect(mocks.loadTask).toHaveBeenCalledWith(7, expect.objectContaining({ throwOnError: true }))
  })

  it('starts a new generation immediately and rejects late writes from the old refresh', async () => {
    let finishComputers: () => void = () => undefined
    mocks.fetchComputers
      .mockImplementationOnce(
        (options: { shouldCommit(): boolean }) =>
          new Promise<void>((resolve) => {
            finishComputers = () => {
              if (options.shouldCommit()) mocks.visibleData = 'old-account'
              resolve()
            }
          }),
      )
      .mockImplementationOnce(async (options: { shouldCommit(): boolean }) => {
        if (options.shouldCommit()) mocks.visibleData = 'new-account'
      })
    const oldRefresh = refreshAppData()

    clearAppData()
    expect(mocks.resetStore).toHaveBeenCalledTimes(10)
    const newRefresh = refreshAppData()
    expect(mocks.fetchComputers).toHaveBeenCalledTimes(2)
    await newRefresh
    expect(mocks.visibleData).toBe('new-account')

    finishComputers()
    await oldRefresh

    expect(mocks.resetStore).toHaveBeenCalledTimes(10)
    expect(mocks.fetchComputers).toHaveBeenCalledTimes(2)
    expect(mocks.visibleData).toBe('new-account')
  })

  it('clears account-scoped usage and model-performance state', () => {
    clearAppData()
    const stores = mocks.resetStore.mock.calls.map(
      ([initial]: [initial?: { store?: string }]) => initial?.store,
    )
    expect(stores).toContain('usage')
    expect(stores).toContain('performance')
    expect(mocks.resetSelection).toHaveBeenCalledOnce()
  })
})
