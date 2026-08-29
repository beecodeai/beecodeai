import type { GlobalStreamEvent } from '@/lib/schemas/index.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'

interface RefreshState {
  dirty: boolean
}

const refreshes = new Map<string, RefreshState>()

function runRefresh(key: string, state: RefreshState, refresh: () => Promise<unknown>): void {
  const current = refresh().catch((error) => {
    console.warn(`[GlobalEvents] refresh failed for ${key}`, error)
  })
  void current.finally(() => {
    if (refreshes.get(key) !== state) return
    if (state.dirty) {
      state.dirty = false
      runRefresh(key, state, refresh)
      return
    }
    refreshes.delete(key)
  })
}

function refreshOnce(key: string, refresh: () => Promise<unknown>): void {
  const existing = refreshes.get(key)
  if (existing) {
    existing.dirty = true
    return
  }
  const state = { dirty: false }
  refreshes.set(key, state)
  runRefresh(key, state, refresh)
}

export function handleGlobalEvent(event: GlobalStreamEvent | null | undefined): void {
  if (!event || typeof event !== 'object') return
  if (event.type === 'task.created' || event.type === 'task.updated') {
    if (!event.taskId) return
    refreshOnce(`task:${event.taskId}`, async () => {
      const store = useTaskStore.getState()
      await (Object.hasOwn(store.eventLogs, event.taskId)
        ? store.loadTask(event.taskId)
        : store.refreshTaskMetadata(event.taskId))
      const task = useTaskStore.getState().taskById[event.taskId]
      const sessions = useSessionStore.getState()
      if (task?.status === 'open' && !sessions.latestSummaryLoadedTaskIds[event.taskId])
        await sessions.fetchLatestSessionSummaries([event.taskId])
    })
    return
  }
  if (event.type === 'session.created' || event.type === 'session.updated') {
    if (!event.sessionId || !event.taskId) return
    refreshOnce(`session:${event.sessionId}`, () =>
      useSessionStore.getState().refreshSession(event.sessionId, {
        updateLatestWhenSummaryUnknown: event.type === 'session.created',
      }),
    )
    return
  }
  if (event.type === 'computer.updated') {
    if (!event.computerId) return
    refreshOnce(`computer:${event.computerId}`, () =>
      useComputerStore.getState().refreshComputer(event.computerId),
    )
    return
  }
  console.debug('[GlobalEvents] Unknown event type')
}

let unsubscribe: (() => void) | null = null

export function initGlobalEvents(client: {
  onGlobalEvent: (callback: (event: GlobalStreamEvent) => void) => () => void
}): void {
  unsubscribe?.()
  unsubscribe = client.onGlobalEvent(handleGlobalEvent)
}

export function cleanupGlobalEvents(): void {
  unsubscribe?.()
  unsubscribe = null
  refreshes.clear()
}
