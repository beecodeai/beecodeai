/**
 * App 生命周期监听 — Capacitor AppState 感知
 *
 * 监听 Android 前后台切换，在 APP 回到前台时触发回调。
 * 用于前台恢复 WebSocket 连接。
 *
 * 使用方式：
 *   initAppLifecycle({ onForeground: () => { ... } })
 *
 * 内部保证只注册一次 listener（模块级 _initialized 标志）。
 *
 * 在纯 Web 浏览器环境中，此模块会静默跳过所有 Capacitor API 调用。
 */

import type { PluginListenerHandle } from '@capacitor/core'
import { isCapacitor } from '@/utils/platform'

let _initialized = false
let _listenerHandle: PluginListenerHandle | null = null
let _listenerPromise: Promise<PluginListenerHandle> | null = null

/** 上一次已知的 isActive 状态。模块加载时假设前台（true）。 */
let _lastActive = true

export interface AppLifecycleCallbacks {
  onForeground?: () => void
}

/**
 * 初始化 APP 生命周期监听。重复调用安全（幂等）。
 *
 * 在纯 Web 环境中会静默跳过（不注册任何监听器）。
 *
 * @param callbacks.onForeground — APP 从后台回到前台时调用
 */
export async function initAppLifecycle(callbacks: AppLifecycleCallbacks): Promise<void> {
  if (_initialized) return

  // 纯 Web 环境跳过 Capacitor 生命周期监听
  if (!isCapacitor()) {
    _initialized = true
    return
  }

  _initialized = true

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

  _listenerPromise
    .then((handle) => {
      _listenerHandle = handle
    })
    .catch((err) => {
      console.warn('[AppLifecycle] failed to register appStateChange listener:', err)
      _initialized = false
    })
}

/** 清理 listener（用于测试或 HMR）。 */
export function disposeAppLifecycle(): void {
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
  _initialized = false
  _lastActive = true
}

/** 获取当前前台/后台状态（仅在 Capacitor 环境下有意义）。 */
export function isLastActive(): boolean {
  return _lastActive
}
