/** WS 重连后只刷新中心事实；Task 正文不通过 WebSocket 订阅。 */
import type { ConnectionStatus } from '@/lib/sdk/index.js'
import { useSessionStore } from '@/services/session-store.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'
import { useTaskStore } from '@/services/task-store.js'

let previousStatus: ConnectionStatus = 'disconnected'
let connectedOnce = false
let unsubscribe: (() => void) | null = null
let refreshing = false

export function initReconnectHandler(client: {
  onStatus: (callback: (status: ConnectionStatus) => void) => () => void
}): void {
  unsubscribe?.()
  previousStatus = 'disconnected'
  connectedOnce = false
  refreshing = false
  unsubscribe = client.onStatus(handleStatusChange)
}

export function cleanupReconnectHandler(): void {
  unsubscribe?.()
  unsubscribe = null
  previousStatus = 'disconnected'
  connectedOnce = false
  refreshing = false
}

function handleStatusChange(status: ConnectionStatus): void {
  if (previousStatus === 'connected' && status !== 'connected') {
    subscriptionRegistry.interruptAll()
  }
  if (previousStatus !== 'connected' && status === 'connected') {
    if (connectedOnce) {
      void refreshCentralSnapshots()
      void subscriptionRegistry.resumeAll()
    }
    connectedOnce = true
  }
  previousStatus = status
}

async function refreshCentralSnapshots(): Promise<void> {
  if (refreshing) return
  refreshing = true
  try {
    await Promise.allSettled([
      useTaskStore.getState().fetchTasks(),
      useSessionStore.getState().fetchAllSessions(),
    ])
    await Promise.allSettled(
      Object.keys(useTaskStore.getState().tasks).map((taskId) =>
        useTaskStore.getState().loadTask(taskId),
      ),
    )
  } finally {
    refreshing = false
  }
}
