import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppState } from '@/hooks/use-app-state'

const mocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(),
  getClient: vi.fn(),
  initClient: vi.fn(),
  ensureConnected: vi.fn(),
  health: vi.fn(),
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

vi.mock('@/services/server-url', () => ({ getServerUrl: mocks.getServerUrl }))
vi.mock('@/services/agent-client', () => ({
  getClient: mocks.getClient,
  initClient: mocks.initClient,
  ensureConnected: mocks.ensureConnected,
}))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: { getState: () => ({ fetchComputers: mocks.fetchComputers }) },
}))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: { getState: () => ({ fetchAgents: mocks.fetchAgents }) },
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: { getState: () => ({ fetchRepos: mocks.fetchRepos }) },
}))
vi.mock('@/services/collection-store', () => ({
  useCollectionStore: { getState: () => ({ fetchCollections: mocks.fetchCollections }) },
}))
vi.mock('@/services/provider-store', () => ({
  useProviderStore: { getState: () => ({ fetchProviders: mocks.fetchProviders }) },
}))
vi.mock('@/services/task-store', () => ({
  useTaskStore: {
    getState: () => ({
      tasks: mocks.tasks,
      fetchTasks: mocks.fetchTasks,
      loadTask: mocks.loadTask,
    }),
  },
}))
vi.mock('@/services/session-store', () => ({
  useSessionStore: { getState: () => ({ fetchAllSessions: mocks.fetchAllSessions }) },
}))

describe('useAppState Server bootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.tasks = {
      'task-open': { status: 'open' },
      'task-closed': { status: 'closed' },
    }
    mocks.getServerUrl.mockReturnValue('http://server.test')
    mocks.getClient.mockReturnValue({ server: { health: mocks.health } })
    mocks.health.mockResolvedValue({ ok: true })
    mocks.ensureConnected.mockResolvedValue(undefined)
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

  it('loads every shared snapshot and open Task events before becoming ready', async () => {
    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))

    expect(mocks.health).toHaveBeenCalledOnce()
    expect(mocks.fetchComputers).toHaveBeenCalledOnce()
    expect(mocks.fetchAgents).toHaveBeenCalledOnce()
    expect(mocks.fetchRepos).toHaveBeenCalledOnce()
    expect(mocks.fetchCollections).toHaveBeenCalledOnce()
    expect(mocks.fetchProviders).toHaveBeenCalledOnce()
    expect(mocks.fetchTasks).toHaveBeenCalledOnce()
    expect(mocks.fetchAllSessions).toHaveBeenCalledOnce()
    expect(mocks.loadTask).toHaveBeenCalledOnce()
    expect(mocks.loadTask).toHaveBeenCalledWith('task-open', { throwOnError: true })
    expect(mocks.ensureConnected).toHaveBeenCalledOnce()
  })

  it('does not become ready until open Task events finish loading', async () => {
    let finishEvents: () => void = () => undefined
    mocks.loadTask.mockReturnValue(new Promise<void>((resolve) => (finishEvents = resolve)))

    const { result } = renderHook(() => useAppState())

    await waitFor(() =>
      expect(mocks.loadTask).toHaveBeenCalledWith('task-open', { throwOnError: true }),
    )
    expect(result.current.status).toBe('loading')

    await act(async () => finishEvents())
    await waitFor(() => expect(result.current.status).toBe('ready'))
  })

  it('keeps the HTTP product usable when the optional realtime connection is initially unavailable', async () => {
    mocks.ensureConnected.mockRejectedValue(new Error('websocket unavailable'))

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.error).toBeNull()
  })

  it('shows an initialization error when any shared snapshot cannot be loaded', async () => {
    mocks.fetchProviders.mockRejectedValue(new Error('provider snapshot unavailable'))

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error).toBe('provider snapshot unavailable')
  })

  it('shows an initialization error when an open Task event snapshot cannot be loaded', async () => {
    mocks.loadTask.mockRejectedValue(new Error('task events unavailable'))

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error).toBe('task events unavailable')
  })

  it('retries the same global bootstrap after an initialization failure', async () => {
    mocks.fetchRepos
      .mockRejectedValueOnce(new Error('repo snapshot unavailable'))
      .mockResolvedValue(undefined)
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('error'))

    act(() => result.current.retry())

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(mocks.fetchRepos).toHaveBeenCalledTimes(2)
    expect(mocks.loadTask).toHaveBeenCalledOnce()
  })
})
