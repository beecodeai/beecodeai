import { beforeEach, describe, expect, it, vi } from 'vitest'

const listSessions = vi.fn()
let clientAvailable = true

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => (clientAvailable ? { session: { list: listSessions } } : null),
}))

const { useSessionStore } = await import('@/services/session-store.js')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

beforeEach(() => {
  clientAvailable = true
  listSessions.mockReset()
  useSessionStore.setState({
    sessions: {},
    loading: false,
    loadingTaskIds: {},
    loadedTaskIds: {},
    taskErrors: {},
    error: null,
  })
})

describe('Session Store loading facts', () => {
  it('tracks each Task request independently', async () => {
    const first = deferred<[]>()
    const second = deferred<[]>()
    listSessions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const firstLoad = useSessionStore.getState().fetchSessions(1)
    const secondLoad = useSessionStore.getState().fetchSessions(2)

    expect(useSessionStore.getState().loadingTaskIds).toEqual({ 1: true, 2: true })

    first.resolve([])
    await firstLoad
    expect(useSessionStore.getState().loadingTaskIds).toEqual({ 1: false, 2: true })
    expect(useSessionStore.getState().loadedTaskIds).toEqual({ 1: true })

    second.resolve([])
    await secondLoad
    expect(useSessionStore.getState().loadingTaskIds).toEqual({ 1: false, 2: false })
    expect(useSessionStore.getState().loadedTaskIds).toEqual({ 1: true, 2: true })
  })

  it('marks known zero-Session Tasks loaded after the complete snapshot succeeds', async () => {
    listSessions.mockResolvedValue([])

    await useSessionStore.getState().fetchAllSessions({ taskIds: [1, 2] })

    expect(useSessionStore.getState().sessions).toEqual({ 1: [], 2: [] })
    expect(useSessionStore.getState().loadedTaskIds).toEqual({ 1: true, 2: true })
  })

  it('does not call a failed Task request loaded', async () => {
    listSessions.mockRejectedValue(new Error('network failed'))

    await useSessionStore.getState().fetchSessions(1)

    expect(useSessionStore.getState().loadingTaskIds[1]).toBe(false)
    expect(useSessionStore.getState().loadedTaskIds[1]).toBeUndefined()
    expect(useSessionStore.getState().taskErrors[1]).toBe('network failed')
  })

  it('records a Task error when the client is disconnected', async () => {
    clientAvailable = false

    await useSessionStore.getState().fetchSessions(1)

    expect(useSessionStore.getState().loadingTaskIds[1]).toBe(false)
    expect(useSessionStore.getState().loadedTaskIds[1]).toBeUndefined()
    expect(useSessionStore.getState().taskErrors[1]).toBe('客户端未连接')
  })

  it('serializes refreshes of the same Task so the later snapshot wins', async () => {
    const first = deferred<[]>()
    const second = deferred<[]>()
    listSessions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const firstLoad = useSessionStore.getState().fetchSessions(1)
    const secondLoad = useSessionStore.getState().fetchSessions(1)
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1))

    first.resolve([])
    await firstLoad
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2))

    second.resolve([])
    await secondLoad
    expect(useSessionStore.getState().loadingTaskIds[1]).toBe(false)
  })

  it('runs a Task refresh after an in-flight complete snapshot', async () => {
    const completeSnapshot = deferred<[]>()
    const taskSnapshot = deferred<[]>()
    listSessions
      .mockReturnValueOnce(completeSnapshot.promise)
      .mockReturnValueOnce(taskSnapshot.promise)

    const completeLoad = useSessionStore.getState().fetchAllSessions({ taskIds: [1] })
    const taskLoad = useSessionStore.getState().fetchSessions(1)
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1))

    completeSnapshot.resolve([])
    await completeLoad
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2))

    taskSnapshot.resolve([])
    await taskLoad
    expect(useSessionStore.getState().loadingTaskIds[1]).toBe(false)
  })

  it('runs a complete snapshot after an in-flight Task refresh', async () => {
    const taskSnapshot = deferred<[]>()
    const completeSnapshot = deferred<[]>()
    listSessions
      .mockReturnValueOnce(taskSnapshot.promise)
      .mockReturnValueOnce(completeSnapshot.promise)

    const taskLoad = useSessionStore.getState().fetchSessions(1)
    const completeLoad = useSessionStore.getState().fetchAllSessions({ taskIds: [1] })
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1))

    taskSnapshot.resolve([])
    await taskLoad
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2))

    completeSnapshot.resolve([])
    await completeLoad
    expect(useSessionStore.getState().loadedTaskIds[1]).toBe(true)
  })
})
