import type { GlobalStreamEvent } from '@/lib/schemas/index.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'

interface RefreshState {
  dirty: boolean
}

const refreshes = new Map<string, RefreshState>()

/**
 * task.created/updated 只带任务 ID，客户端需重新读权威数据。评论刷屏会连续推同一任务，
 * 若每条都发 task/get 会造成请求风暴；这里用一个固定时间窗合并：窗口内同一任务只刷新一次，
 * 窗口结束统一处理。session/computer 事件保留即时语义。
 */
const TASK_EVENT_DEBOUNCE_MS = 300
const pendingTaskIds = new Set<number>()
let taskWindowTimer: ReturnType<typeof setTimeout> | null = null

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

function refreshTask(taskId: number): void {
  refreshOnce(`task:${taskId}`, async () => {
    const store = useTaskStore.getState()
    await (Object.hasOwn(store.eventLogs, taskId)
      ? store.loadTask(taskId)
      : store.refreshTaskMetadata(taskId))
    const task = useTaskStore.getState().taskById[taskId]
    const sessions = useSessionStore.getState()
    if (task?.status === 'open' && !sessions.latestSummaryLoadedTaskIds[taskId])
      await sessions.fetchLatestSessionSummaries([taskId])
  })
}

function scheduleTaskEvent(taskId: number): void {
  pendingTaskIds.add(taskId)
  if (taskWindowTimer) return
  taskWindowTimer = setTimeout(() => {
    taskWindowTimer = null
    const ids = [...pendingTaskIds]
    pendingTaskIds.clear()
    for (const id of ids) refreshTask(id)
  }, TASK_EVENT_DEBOUNCE_MS)
}

export function handleGlobalEvent(event: GlobalStreamEvent | null | undefined): void {
  if (!event || typeof event !== 'object') return
  if (event.type === 'task.created' || event.type === 'task.updated') {
    if (!event.taskId) return
    scheduleTaskEvent(event.taskId)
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
  if (event.type === 'repo.updated') {
    if (!event.repoId) return
    // 删除也是这一种：取不到该库时 refreshRepo 会把它从本机 store 移除。
    refreshOnce(`repo:${event.repoId}`, () => useRepoStore.getState().refreshRepo(event.repoId))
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
  pendingTaskIds.clear()
  if (taskWindowTimer) {
    clearTimeout(taskWindowTimer)
    taskWindowTimer = null
  }
}
