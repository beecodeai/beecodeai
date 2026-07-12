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

import { STORAGE_KEYS } from '@/constants/config.js'
import type { SdkClient } from '@/lib/sdk/client.js'
import { createClient } from '@/lib/sdk/client.js'
import type { ConnectionStatus } from '@/lib/sdk/index.js'
import { initAppLifecycle } from '@/services/app-lifecycle.js'
import { cleanupGlobalEvents, initGlobalEvents } from '@/services/global-events.js'
import { cleanupReconnectHandler, initReconnectHandler } from '@/services/reconnect-handler.js'
import { cleanupSessionEvents, initSessionEvents } from '@/services/session-events.js'
import { cleanupTaskEvents, initTaskEvents } from '@/services/task-events.js'

// ---------------------------------------------------------------------------
// URL 管理 (host:port 格式)
// ---------------------------------------------------------------------------

let cachedHost: string | null = null

/**
 * 从 URL 参数读取 daemon 地址
 * 优先级：URL ?daemon= > localStorage > null
 */
function getDaemonUrlFromParams(): string | null {
  if (typeof window === 'undefined') return null
  const params = new URLSearchParams(window.location.search)
  const daemon = params.get('daemon')
  if (!daemon) return null
  // 校验格式：host:port
  const match = daemon.match(/^([a-zA-Z0-9._-]+):(\d+)$/)
  if (!match) return null
  return daemon
}

export function getDaemonUrl(): string | null {
  // 1. URL 参数优先
  const paramUrl = getDaemonUrlFromParams()
  if (paramUrl) {
    // 写入 localStorage 并清理 URL 参数
    setDaemonUrl(paramUrl)
    try {
      const url = new URL(window.location.href)
      url.searchParams.delete('daemon')
      window.history.replaceState({}, '', url.toString())
    } catch {
      // ignore
    }
    return paramUrl
  }
  // 2. 缓存
  if (cachedHost) return cachedHost
  // 3. localStorage
  const host = localStorage.getItem(STORAGE_KEYS.DAEMON_URL)
  cachedHost = host
  return host
}

export function setDaemonUrl(host: string): void {
  const clean = host.replace(/\/+$/, '')
  cachedHost = clean
  localStorage.setItem(STORAGE_KEYS.DAEMON_URL, clean)
}

export function clearDaemonUrl(): void {
  cachedHost = null
  localStorage.removeItem(STORAGE_KEYS.DAEMON_URL)
}

// ---------------------------------------------------------------------------
// SDK client 全局状态
// ---------------------------------------------------------------------------

let _client: SdkClient | null = null
let _currentUrl: string | null = null
let _connecting: Promise<void> | null = null
let _reconnecting = false
let _lifecycleInitialized = false
const _globalListeners = new Set<(status: ConnectionStatus) => void>()

export function getClient(): SdkClient | null {
  return _client
}

function _forwarder(status: ConnectionStatus): void {
  for (const cb of _globalListeners) {
    try {
      cb(status)
    } catch (e) {
      console.warn('[AgentClient] status listener error:', e)
    }
  }
}

// ---------------------------------------------------------------------------
// initClient(host) — 创建 client，不连接 WS
// ---------------------------------------------------------------------------

/**
 * 创建 SDK client 并保存 URL，但不立即建立 WebSocket。
 * setup 页面调用此函数，实际 WS 连接延迟到 ensureConnected()。
 */
export function initClient(host: string): void {
  const url = `http://${host}`

  if (url === _currentUrl && _client) {
    return
  }

  // 关闭旧 client
  if (_client) {
    _client.close().catch((e) => {
      console.warn('[AgentClient] old client.close failed (non-critical):', e)
    })
    _client = null
  }

  _client = createClient({ url })
  _client.onStatus(_forwarder)
  _currentUrl = url
  _connecting = null

  // 初始化三类事件监听器（v4.3 三类事件模型）
  initGlobalEvents(_client) // 全局通知：task.created / session.created / session.updated
  initTaskEvents(_client) // per-task 推送：8 种业务事件
  initSessionEvents(_client) // per-session SDK 消息流 → 派生 AgentState

  // 注册重连处理器（WS 重连后自动重新订阅所有 task/session）
  initReconnectHandler(_client)

  // 注册 APP 前台恢复监听（仅一次，纯 Web 环境会静默跳过）
  if (!_lifecycleInitialized) {
    _lifecycleInitialized = true
    initAppLifecycle({
      onForeground: () => {
        if (!_client) return
        // 重置退避计数器，让重连从 1s 重新开始
        _client.resetReconnect()
        forceReconnect().catch((e) => {
          console.warn('[AgentClient] foreground reconnect failed:', e)
        })
      },
      onNetworkRecovery: () => {
        if (!_client) return
        // 网络恢复时：重置退避计数器 + 强制重连（绕过 _connecting 守卫）
        _client.resetReconnect()
        forceReconnect().catch((e) => {
          console.warn('[AgentClient] network recovery reconnect failed:', e)
        })
      },
    }).catch((err) => {
      console.warn('[AgentClient] initAppLifecycle failed:', err)
    })
  }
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
  if (!_client) throw new Error('未初始化，请先连接 daemon')
  if (_client.status === 'connected') return
  if (_connecting) return _connecting

  _connecting = _client.connect()
  try {
    await _connecting
  } finally {
    _connecting = null
  }
}

/**
 * 强制重新建立 WebSocket 连接。
 *
 * 与 ensureConnected() 不同，本函数会放弃旧的 _connecting Promise，
 * 直接创建新的连接尝试。用于网络恢复等场景，避免复用可能即将超时的旧 Promise。
 */
async function forceReconnect(): Promise<void> {
  if (!_client) throw new Error('未初始化，请先连接 daemon')

  // 防重入：onForeground 和 onNetworkRecovery 可能并发触发
  if (_reconnecting) return
  _reconnecting = true

  try {
    // 放弃旧的 _connecting Promise（如果存在）
    if (_connecting) {
      console.debug('[AgentClient] forceReconnect: abandoning old _connecting promise')
      _connecting = null
    }

    // 如果已连接，先断开再重连
    if (_client.status === 'connected') {
      await _client.close()
    }

    // 创建新的连接
    _connecting = _client.connect()
    try {
      await _connecting
    } finally {
      _connecting = null
    }
  } finally {
    _reconnecting = false
  }
}

// ---------------------------------------------------------------------------
// disconnect() — 完全断开
// ---------------------------------------------------------------------------

export async function disconnect(): Promise<void> {
  if (_client) {
    cleanupGlobalEvents()
    cleanupTaskEvents()
    cleanupSessionEvents()
    cleanupReconnectHandler()
    await _client.close()
    _client = null
  }
  _currentUrl = null
  _connecting = null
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
