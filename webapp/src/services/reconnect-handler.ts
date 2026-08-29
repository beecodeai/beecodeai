/** WS 重连后刷新 App 全局中心事实，并恢复页面级 relay。 */
import type { ConnectionStatus } from '@/lib/sdk/index.js'
import { refreshAppData } from '@/services/app-data.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'

let previousStatus: ConnectionStatus = 'disconnected'
let connectedOnce = false
let unsubscribe: (() => void) | null = null

export function initReconnectHandler(client: {
  onStatus: (callback: (status: ConnectionStatus) => void) => () => void
}): void {
  unsubscribe?.()
  previousStatus = 'disconnected'
  connectedOnce = false
  unsubscribe = client.onStatus(handleStatusChange)
}

export function cleanupReconnectHandler(): void {
  unsubscribe?.()
  unsubscribe = null
  previousStatus = 'disconnected'
  connectedOnce = false
}

function handleStatusChange(status: ConnectionStatus): void {
  if (previousStatus === 'connected' && status !== 'connected') {
    subscriptionRegistry.interruptAll()
  }
  if (previousStatus !== 'connected' && status === 'connected') {
    if (connectedOnce) {
      void subscriptionRegistry.resumeAll().then(() =>
        refreshAppData().catch((error) => {
          console.warn('[Reconnect] global App refresh failed', error)
        }),
      )
    }
    connectedOnce = true
  }
  previousStatus = status
}
