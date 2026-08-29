import { beforeEach, describe, expect, it, vi } from 'vitest'

const listPage = vi.fn()
const get = vi.fn()
let clientAvailable = true

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => (clientAvailable ? { session: { listPage, get } } : null),
}))

const { useSessionStore } = await import('@/services/session-store.js')

const row = (id: number, taskId = 1, agentId = 1, updatedAt = id) => ({
  id,
  taskId,
  agentId,
  computerId: 1,
  desiredState: 'active' as const,
  desiredReason: null,
  lastStatus: 'idle' as const,
  lastStatusAt: updatedAt,
  createdAt: id,
  updatedAt,
  desiredEndedAt: null,
})

beforeEach(() => {
  clientAvailable = true
  listPage.mockReset()
  get.mockReset()
  useSessionStore.setState({
    sessionById: {},
    sessionIdsByTask: {},
    latestSessionIdByTaskAgent: {},
    latestSummaryLoadedTaskIds: {},
    sessionPageCursorByTask: {},
    sessionHasMoreByTask: {},
    sessionTotalByTask: {},
    loading: false,
    loadingTaskIds: {},
    loadedTaskIds: {},
    taskErrors: {},
    error: null,
  })
})

describe('Session Store bounded loading and SSOT', () => {
  it('loads the first Task history page into ID indexes', async () => {
    listPage.mockResolvedValue({
      items: [row(2), row(1)],
      nextCursor: 'next',
      hasMore: true,
      total: 3,
    })
    await useSessionStore.getState().fetchSessions(1)
    const state = useSessionStore.getState()
    expect(state.sessionIdsByTask[1]).toEqual([2, 1])
    expect(state.sessionById[2]).toMatchObject({ id: 2 })
    expect(state.loadedTaskIds[1]).toBe(true)
    expect(state.sessionHasMoreByTask[1]).toBe(true)
  })

  it('loads more without duplicating Session entities', async () => {
    useSessionStore.setState({
      sessionById: { 2: row(2) },
      sessionIdsByTask: { 1: [2] },
      sessionPageCursorByTask: { 1: 'next' },
      sessionHasMoreByTask: { 1: true },
    })
    listPage.mockResolvedValue({
      items: [row(2), row(1)],
      nextCursor: null,
      hasMore: false,
      total: 2,
    })
    await useSessionStore.getState().loadMoreSessions(1)
    expect(useSessionStore.getState().sessionIdsByTask[1]).toEqual([2, 1])
    expect(Object.keys(useSessionStore.getState().sessionById)).toEqual(['1', '2'])
  })

  it('authoritatively replaces latest mappings while retaining detail entities', async () => {
    useSessionStore.setState({
      sessionById: { 1: row(1) },
      sessionIdsByTask: { 1: [1] },
      latestSessionIdByTaskAgent: { '1:1': 1 },
    })
    listPage.mockResolvedValue({ items: [], nextCursor: null, hasMore: false, total: 0 })
    await useSessionStore.getState().fetchLatestSessionSummaries([1])
    const state = useSessionStore.getState()
    expect(state.latestSessionIdByTaskAgent['1:1']).toBeUndefined()
    expect(state.sessionById[1]).toBeDefined()
    expect(state.latestSummaryLoadedTaskIds[1]).toBe(true)
  })

  it('merges a point refresh by updatedAt and updates both loaded indexes', async () => {
    useSessionStore.setState({
      sessionById: { 1: row(1, 1, 1, 10) },
      sessionIdsByTask: { 1: [1] },
      loadedTaskIds: { 1: true },
      latestSummaryLoadedTaskIds: { 1: true },
      latestSessionIdByTaskAgent: { '1:1': 1 },
    })
    get.mockResolvedValue(row(2, 1, 1, 20))
    await useSessionStore.getState().refreshSession(2)
    const state = useSessionStore.getState()
    expect(state.sessionIdsByTask[1]).toEqual([2, 1])
    expect(state.latestSessionIdByTaskAgent['1:1']).toBe(2)
  })

  it('projects a newly created Session before the Task summary is loaded', async () => {
    get.mockResolvedValue(row(2, 1, 1, 20))
    await useSessionStore.getState().refreshSession(2, { updateLatestWhenSummaryUnknown: true })
    const state = useSessionStore.getState()
    expect(state.sessionById[2]).toMatchObject({ id: 2 })
    expect(state.latestSessionIdByTaskAgent['1:1']).toBe(2)
    expect(state.latestSummaryLoadedTaskIds[1]).toBeUndefined()
  })

  it('records a Task error when disconnected', async () => {
    clientAvailable = false
    await useSessionStore.getState().fetchSessions(1)
    expect(useSessionStore.getState().taskErrors[1]).toBe('客户端未连接')
  })
})
