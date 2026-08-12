import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionStatus } from '@/lib/sdk/index.js'

const taskStore = {
  tasks: {} as Record<string, unknown>,
  fetchTasks: vi.fn().mockResolvedValue(undefined),
  loadTask: vi.fn().mockResolvedValue(undefined),
}
const sessionStore = { fetchAllSessions: vi.fn().mockResolvedValue(undefined) }
vi.mock('@/services/task-store.js', () => ({ useTaskStore: { getState: () => taskStore } }))
vi.mock('@/services/session-store.js', () => ({
  useSessionStore: { getState: () => sessionStore },
}))

let statusCallback: ((status: ConnectionStatus) => void) | null = null
const client = {
  onStatus: vi.fn((callback: (status: ConnectionStatus) => void) => {
    statusCallback = callback
    return () => {
      statusCallback = null
    }
  }),
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  vi.clearAllMocks()
  taskStore.tasks = {}
  statusCallback = null
  taskStore.fetchTasks.mockResolvedValue(undefined)
})

describe('ReconnectHandler central snapshot convergence', () => {
  it('does not refresh on the initial connection', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(client)
    statusCallback?.('connected')
    await flush()
    expect(taskStore.fetchTasks).not.toHaveBeenCalled()
  })

  it('refreshes Task/Session HTTP snapshots and each Task cursor after reconnect', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    taskStore.fetchTasks.mockImplementation(async () => {
      taskStore.tasks = { 'task-1': {}, 'task-2': {} }
    })
    initReconnectHandler(client)
    statusCallback?.('connected')
    statusCallback?.('disconnected')
    statusCallback?.('connected')
    await flush()
    expect(taskStore.fetchTasks).toHaveBeenCalledTimes(1)
    expect(sessionStore.fetchAllSessions).toHaveBeenCalledTimes(1)
    expect(taskStore.loadTask).toHaveBeenCalledWith('task-1')
    expect(taskStore.loadTask).toHaveBeenCalledWith('task-2')
  })

  it('coalesces duplicate reconnect notifications while refresh is pending', async () => {
    let finish!: () => void
    taskStore.fetchTasks.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(client)
    statusCallback?.('connected')
    statusCallback?.('disconnected')
    statusCallback?.('connected')
    statusCallback?.('disconnected')
    statusCallback?.('connected')
    expect(taskStore.fetchTasks).toHaveBeenCalledTimes(1)
    finish()
    await flush()
  })
})
