/**
 * Agent 客户端 — SDK 适配层 (Web 版)
 *
 * 全局长驻设计：
 * - SDK client 是单例，initClient 创建但不立即连接 WS
 * - ensureConnected 在首次 query 时才建立 WS（lazy connection）
 * - onStatus 通过全局转发器分发，不受 client 实例替换影响
 * - UI 页面纯观察，不驱动连接
 * - 监听 Capacitor AppState，APP 从后台恢复时主动重连 WS
 */

import type { SdkClient } from '@/lib/sdk/client.js'
import { createClient } from '@/lib/sdk/client.js'
import type { SdkError } from '@/lib/sdk/errors.js'
import type { ConnectionStatus } from '@/lib/sdk/index.js'
import { initAppLifecycle } from '@/services/app-lifecycle.js'
import { useBackupStatusStore } from '@/services/backup-status-store.js'
import { initGlobalEvents } from '@/services/global-events.js'
import { humanSessionStore } from '@/services/human-session.js'
import { useReadOnlyNoticeStore } from '@/services/read-only-notice-store'
import { initReconnectHandler } from '@/services/reconnect-handler.js'
import { refreshServerFeatures } from '@/services/server-features-store'
import { initSessionEvents } from '@/services/session-events.js'

// ---------------------------------------------------------------------------
// Server URL identity
// ---------------------------------------------------------------------------

export { getServerUrl } from '@/services/server-url.js'

// ---------------------------------------------------------------------------
// SDK client 全局状态
// ---------------------------------------------------------------------------

let _client: SdkClient | null = null
let _currentUrl: string | null = null
let _lifecycleInitialized = false
/** 本进程内是否成功建立过连接；避免未登录/从未连接时对每个网络事件反复发起连接。 */
let _everConnected = false
const _globalListeners = new Set<(status: ConnectionStatus) => void>()
export interface HumanSessionInvalidContext {
  error: SdkError
  client: SdkClient
  credential: string
}

const _humanSessionInvalidListeners = new Set<(context: HumanSessionInvalidContext) => void>()

export function getClient(): SdkClient | null {
  return _client
}

function _forwarder(status: ConnectionStatus): void {
  if (status === 'connected') _everConnected = true
  else if (status === 'disconnected') _everConnected = false
  console.info(`[connection] ${status}`)
  for (const cb of _globalListeners) {
    try {
      cb(status)
    } catch (e) {
      console.warn('[AgentClient] status listener error:', e)
    }
  }
}

/**
 * 网络事件统一入口。
 * - 已连接且 genuine 变化（force=true）：强制换代，替换可能已失效的连接；
 * - 未连接：取消退避、立即重试（connect 会跟随在途 attempt，不换代）。
 */
function reconnectForNetworkEvent(force: boolean): void {
  if (!_client) return
  if (_client.status === 'connected') {
    if (force) {
      _client.reconnectNow('online').catch((e) => {
        console.warn('[AgentClient] network recovery reconnect failed:', e)
      })
    }
    return
  }
  // 未登录/从未连接时不发起连接，避免重复事件造成无意义的重试与告警。
  if (!_everConnected) return
  _client.connect().catch((e) => {
    console.warn('[AgentClient] network available reconnect failed:', e)
  })
}

function ensureLifecycleInitialized(): void {
  if (_lifecycleInitialized) return
  _lifecycleInitialized = true
  initAppLifecycle({
    onForeground: () => {
      if (!_client) return
      _client.reconnectNow('foreground').catch((e) => {
        console.warn('[AgentClient] foreground reconnect failed:', e)
      })
      // 回前台刷新备份角标；store 的 enabled 门禁保证非超管不请求。
      void useBackupStatusStore.getState().refresh()
      // 部署能力可能在其他设备 / 运维操作后变化：回前台重读一次，失败保留旧值。
      void refreshServerFeatures(_client).catch((error) => {
        console.warn('[AgentClient] foreground features refresh failed:', error)
      })
    },
    onNetworkAvailable: () => {
      // Android 会对同一网络重复回调 connected:true；默认不落盘，真实恢复由
      // onNetworkRecovery 记 info。
      console.debug('[lifecycle] networkStatusChange available')
      reconnectForNetworkEvent(false)
    },
    onNetworkRecovery: () => {
      console.info('[lifecycle] networkStatusChange recovered')
      reconnectForNetworkEvent(true)
    },
  }).catch((err) => {
    _lifecycleInitialized = false
    console.warn('[AgentClient] initAppLifecycle failed:', err)
  })
}

// ---------------------------------------------------------------------------
// initClient(host) — 创建 client，不连接 WS
// ---------------------------------------------------------------------------

/**
 * 创建 Server SDK client 并保存 URL，但不立即建立 WebSocket。
 * setup 页面调用此函数，实际 WS 连接延迟到 ensureConnected()。
 */
export function initClient(url: string): void {
  if (url === _currentUrl && _client) {
    ensureLifecycleInitialized()
    return
  }

  // 关闭旧 client
  if (_client) {
    _client.close().catch((e) => {
      console.warn('[AgentClient] old client.close failed (non-critical):', e)
    })
    _client = null
  }

  let client: SdkClient
  client = createClient({
    url,
    credentialProvider: () => humanSessionStore.get(url),
    onHumanSessionInvalid: (error, credential) => {
      for (const listener of _humanSessionInvalidListeners) listener({ error, client, credential })
    },
    onReadOnlyAccount: (error) => {
      useReadOnlyNoticeStore.getState().show(error)
    },
    onWsHandshakeRejected: () => {
      if (_client !== client) return
      void client.auth.me().catch(() => undefined)
    },
  })
  _everConnected = false
  _client = client
  _client.onStatus(_forwarder)
  initGlobalEvents(_client)
  initSessionEvents(_client)
  initReconnectHandler(_client)
  _currentUrl = url

  ensureLifecycleInitialized()
}

// ---------------------------------------------------------------------------
// ensureConnected() — 确保 WS 已连接（lazy）
// ---------------------------------------------------------------------------

/**
 * 确保 SDK client 的 WebSocket 已连接。
 * 首次调用或重连时建立 WS，后续调用幂等。
 * 在发送 query 前调用。
 */
export async function ensureConnected(): Promise<void> {
  if (!_client) throw new Error('未初始化，请先连接服务器')
  if (_client.status === 'connected') return
  await _client.connect()
}

export async function disconnectRealtime(): Promise<void> {
  if (_client) await _client.close()
}

// ---------------------------------------------------------------------------
// onStatus(cb) — 全局状态监听
// ---------------------------------------------------------------------------

export function onStatus(cb: (status: ConnectionStatus) => void): () => void {
  _globalListeners.add(cb)
  const current = _client?.status ?? 'disconnected'
  try {
    cb(current)
  } catch (e) {
    console.warn('[AgentClient] status listener error:', e)
  }
  return () => {
    _globalListeners.delete(cb)
  }
}

export function onHumanSessionInvalid(
  cb: (context: HumanSessionInvalidContext) => void,
): () => void {
  _humanSessionInvalidListeners.add(cb)
  return () => {
    _humanSessionInvalidListeners.delete(cb)
  }
}
