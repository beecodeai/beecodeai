import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fetchComputers: vi.fn(),
  fetchAgents: vi.fn(),
  fetchRepos: vi.fn(),
  fetchCollections: vi.fn(),
  fetchProviders: vi.fn(),
  fetchTasks: vi.fn(),
  fetchAllSessions: vi.fn(),
  loadTask: vi.fn(),
  tasks: {} as Record<string, { status: 'open' | 'closed' }>,
}))

vi.mock('@/services/computer-store.js', () => ({
  useComputerStore: { getState: () => ({ fetchComputers: mocks.fetchComputers }) },
}))
vi.mock('@/services/agent-store.js', () => ({
  useAgentStore: { getState: () => ({ fetchAgents: mocks.fetchAgents }) },
}))
vi.mock('@/services/repo-store.js', () => ({
  useRepoStore: { getState: () => ({ fetchRepos: mocks.fetchRepos }) },
}))
vi.mock('@/services/collection-store.js', () => ({
  useCollectionStore: { getState: () => ({ fetchCollections: mocks.fetchCollections }) },
}))
vi.mock('@/services/provider-store.js', () => ({
  useProviderStore: { getState: () => ({ fetchProviders: mocks.fetchProviders }) },
}))
vi.mock('@/services/session-store.js', () => ({
  useSessionStore: { getState: () => ({ fetchAllSessions: mocks.fetchAllSessions }) },
}))
vi.mock('@/services/task-store.js', () => ({
  useTaskStore: {
    getState: () => ({
      tasks: mocks.tasks,
      fetchTasks: mocks.fetchTasks,
      loadTask: mocks.loadTask,
    }),
  },
}))

import { refreshAppData } from '@/services/app-data'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.tasks = {}
  for (const mock of [
    mocks.fetchComputers,
    mocks.fetchAgents,
    mocks.fetchRepos,
    mocks.fetchCollections,
    mocks.fetchProviders,
    mocks.fetchTasks,
    mocks.fetchAllSessions,
    mocks.loadTask,
  ]) {
    mock.mockResolvedValue(undefined)
  }
})

describe('global App data refresh', () => {
  it('coalesces concurrent global refresh requests into one snapshot load', async () => {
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
  })
  it('waits for the whole snapshot round before reporting a failure', async () => {
    let finishComputers: () => void = () => undefined
    mocks.fetchComputers.mockReturnValue(
      new Promise<void>((resolve) => {
        finishComputers = resolve
      }),
    )
    mocks.fetchProviders.mockRejectedValue(new Error('provider snapshot unavailable'))
    let settled = false

    const refresh = refreshAppData()
    void refresh.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)

    finishComputers()
    await expect(refresh).rejects.toThrow('provider snapshot unavailable')
  })

  it('loads open Task events with at most eight concurrent requests', async () => {
    mocks.tasks = Object.fromEntries(
      Array.from({ length: 9 }, (_, index) => [`task-${index + 1}`, { status: 'open' as const }]),
    )
    let active = 0
    let maxActive = 0
    mocks.loadTask.mockImplementation(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 0))
      active -= 1
    })

    await refreshAppData()

    expect(mocks.loadTask).toHaveBeenCalledTimes(9)
    expect(maxActive).toBe(8)
  })
})
