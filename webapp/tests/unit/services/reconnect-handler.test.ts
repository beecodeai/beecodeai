import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionStatus } from '@/lib/sdk/index.js'

const taskStore = { tasks: {} as Record<string, unknown>, fetchTasks: vi.fn(), loadTask: vi.fn() }
const sessionStore = { fetchAllSessions: vi.fn() }
const relayRegistry = { interruptAll: vi.fn(), resumeAll: vi.fn() }
vi.mock('@/services/task-store.js', () => ({ useTaskStore: { getState: () => taskStore } }))
vi.mock('@/services/session-store.js', () => ({
  useSessionStore: { getState: () => sessionStore },
}))
vi.mock('@/services/subscription-registry.js', () => ({ subscriptionRegistry: relayRegistry }))

let statusCallback: ((status: ConnectionStatus) => void) | null = null
const client = {
  onStatus: vi.fn((cb: (s: ConnectionStatus) => void) => {
    statusCallback = cb
    return () => {
      statusCallback = null
    }
  }),
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  vi.clearAllMocks()
  statusCallback = null
  taskStore.tasks = {}
  taskStore.fetchTasks.mockResolvedValue(undefined)
  taskStore.loadTask.mockResolvedValue(undefined)
  sessionStore.fetchAllSessions.mockResolvedValue(undefined)
  relayRegistry.resumeAll.mockResolvedValue(undefined)
})

describe('ReconnectHandler', () => {
  it('marks relay subscriptions interrupted on disconnect', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(client)
    statusCallback?.('connected')
    statusCallback?.('disconnected')
    expect(relayRegistry.interruptAll).toHaveBeenCalledTimes(1)
  })

  it('resumes relays and refreshes central snapshots after reconnect', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(client)
    statusCallback?.('connected')
    statusCallback?.('disconnected')
    statusCallback?.('connected')
    await flush()
    expect(relayRegistry.resumeAll).toHaveBeenCalledTimes(1)
    expect(taskStore.fetchTasks).toHaveBeenCalledTimes(1)
    expect(sessionStore.fetchAllSessions).toHaveBeenCalledTimes(1)
  })
})
