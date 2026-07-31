/**
 * App 生命周期监听 — Capacitor AppState 感知 + Web 环境兜底
 *
 * 监听 Android 前后台切换，在 APP 回到前台时触发回调。
 * 用于前台恢复 WebSocket 连接。
 *
 * 使用方式：
 *   initAppLifecycle({ onForeground: () => { ... }, onNetworkRecovery: () => { ... } })
 *
 * 内部保证只注册一次 listener（模块级 _initialized 标志）。
 *
 * 网络恢复监听：
 *   - Capacitor 环境：优先监听原生 networkStatusChange，注册失败时保留 online 兜底
 *   - 纯 Web 环境：监听 online 事件
 *
 * 前台恢复监听（按环境区分）：
 *   - Capacitor 环境：监听 AppState 变化
 *   - 纯 Web 环境：监听 visibilitychange 事件
 */

import type { PluginListenerHandle } from '@capacitor/core'
import { isCapacitor } from '@/utils/platform'

let _initialized = false
let _listenerHandle: PluginListenerHandle | null = null
let _listenerPromise: Promise<PluginListenerHandle> | null = null
let _networkListenerHandle: PluginListenerHandle | null = null
let _networkListenerPromise: Promise<PluginListenerHandle> | null = null

/** 上一次已知的 isActive 状态。模块加载时假设前台（true）。 */
let _lastActive = true

/** 事件监听器引用，用于清理。 */
let _visibilitychangeHandler: (() => void) | null = null
let _onlineHandler: (() => void) | null = null

export interface AppLifecycleCallbacks {
  onForeground?: () => void
  onNetworkRecovery?: () => void
}

/**
 * 初始化 APP 生命周期监听。重复调用安全（幂等）。
 *
 * @param callbacks.onForeground — APP 从后台回到前台时调用
 * @param callbacks.onNetworkRecovery — 网络恢复时调用
 */
export async function initAppLifecycle(callbacks: AppLifecycleCallbacks): Promise<void> {
  if (_initialized) return
  _initialized = true

  // ── 两个环境都注册 online 事件监听 ──
  // Android WebView 也支持 online 事件，前台切换网络时需要立即重连
  _onlineHandler = () => {
    try {
      callbacks.onNetworkRecovery?.()
    } catch (err) {
      console.warn('[AppLifecycle] onNetworkRecovery callback error:', err)
    }
  }
  window.addEventListener('online', _onlineHandler)

  // ── 前台恢复监听（按环境区分） ──
  if (!isCapacitor()) {
    // 纯 Web 环境：监听 visibilitychange
    _visibilitychangeHandler = () => {
      if (!document.hidden) {
        try {
          callbacks.onForeground?.()
        } catch (err) {
          console.warn('[AppLifecycle] onForeground callback error:', err)
        }
      }
    }
    window.addEventListener('visibilitychange', _visibilitychangeHandler)
    return
  }

  try {
    // Capacitor 环境：监听 AppState 变化
    const { App } = await import('@capacitor/app')

    _listenerPromise = App.addListener('appStateChange', ({ isActive }) => {
      const wasActive = _lastActive
      _lastActive = isActive

      if (isActive && !wasActive) {
        try {
          callbacks.onForeground?.()
        } catch (err) {
          console.warn('[AppLifecycle] onForeground callback error:', err)
        }
      }
    })
    _listenerHandle = await _listenerPromise
  } catch (err) {
    if (_onlineHandler) {
      window.removeEventListener('online', _onlineHandler)
      _onlineHandler = null
    }
    _listenerPromise = null
    _listenerHandle = null
    _initialized = false
    console.warn('[AppLifecycle] failed to register appStateChange listener:', err)
    throw err
  }

  try {
    // Android WebView 在部分真机上切换 Wi-Fi 时不会派发 window online，
    // 使用原生 Network 插件作为 Capacitor 环境的可靠网络状态来源。
    const { Network } = await import('@capacitor/network')
    _networkListenerPromise = Network.addListener('networkStatusChange', ({ connected }) => {
      if (!connected) return
      try {
        callbacks.onNetworkRecovery?.()
      } catch (err) {
        console.warn('[AppLifecycle] onNetworkRecovery callback error:', err)
      }
    })
    _networkListenerHandle = await _networkListenerPromise
    if (_onlineHandler) {
      window.removeEventListener('online', _onlineHandler)
      _onlineHandler = null
    }
  } catch (err) {
    _networkListenerPromise = null
    _networkListenerHandle = null
    console.warn('[AppLifecycle] failed to register networkStatusChange listener:', err)
  }
}

/** 清理 listener（用于测试或 HMR）。 */
export function disposeAppLifecycle(): void {
  // 清理 Capacitor 监听器
  if (_listenerHandle) {
    _listenerHandle.remove()
  } else if (_listenerPromise) {
    // handle 尚未 resolve，等 promise 完成后再 remove
    _listenerPromise
      .then((h) => h.remove())
      .catch(() => {
        /* ignore cleanup error */
      })
  }
  _listenerHandle = null
  _listenerPromise = null

  // 清理 Capacitor 网络监听器
  if (_networkListenerHandle) {
    _networkListenerHandle.remove()
  } else if (_networkListenerPromise) {
    _networkListenerPromise
      .then((h) => h.remove())
      .catch(() => {
        /* ignore cleanup error */
      })
  }
  _networkListenerHandle = null
  _networkListenerPromise = null

  // 清理 Web 环境事件监听器
  if (_visibilitychangeHandler) {
    window.removeEventListener('visibilitychange', _visibilitychangeHandler)
    _visibilitychangeHandler = null
  }
  if (_onlineHandler) {
    window.removeEventListener('online', _onlineHandler)
    _onlineHandler = null
  }

  _initialized = false
  _lastActive = true
}

/** 获取当前前台/后台状态（仅在 Capacitor 环境下有意义）。 */
export function isLastActive(): boolean {
  return _lastActive
}
