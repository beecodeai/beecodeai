/**
 * App 生命周期监听 — Capacitor resume 感知 + Web 环境兜底
 *
 * 监听 Android 前后台切换，在 APP 回到前台时触发回调。
 * 用于前台恢复 WebSocket 连接。
 *
 * 使用方式：
 *   initAppLifecycle({ onForeground: () => { ... }, onNetworkRecovery: () => { ... } })
 *   const off = onForeground(() => { ... })   // 页面订阅「回到前台」，卸载时 off()
 *
 * 内部保证只注册一次 listener（模块级 _initialized 标志）。
 *
 * 网络恢复监听：
 *   - Capacitor 环境：优先监听原生 networkStatusChange，注册失败时保留 online 兜底
 *   - 纯 Web 环境：监听 online 事件
 *
 * 前台恢复监听：
 *   - Capacitor 环境：Activity resume 触发 onForeground（覆盖仅 pause/resume 的锁屏场景）
 *   - 纯 Web 环境：visibilitychange 触发 onForeground
 *   - Web 与 Capacitor 都注册 visibilitychange / pagehide / pageshow 打点，用于前后台时序排查
 */

import type { PluginListenerHandle } from '@capacitor/core'
import { isCapacitor } from '@/utils/platform'

let _initialized = false
let _listenerHandle: PluginListenerHandle | null = null
let _listenerPromise: Promise<PluginListenerHandle> | null = null
let _networkListenerHandle: PluginListenerHandle | null = null
let _networkListenerPromise: Promise<PluginListenerHandle> | null = null

/** 「回到前台」订阅者：页面和 initAppLifecycle 都走这里，来源只有一个。 */
const _foregroundListeners = new Set<() => void>()
let _foregroundSourcePromise: Promise<void> | null = null
let _foregroundSourceReady = false
/** initAppLifecycle 挂上的前台回调，dispose 时摘掉。 */
let _initForegroundOff: (() => void) | null = null

/** 事件监听器引用，用于清理。 */
let _visibilitychangeHandler: (() => void) | null = null
let _pagehideHandler: (() => void) | null = null
let _pageshowHandler: (() => void) | null = null
let _onlineHandler: (() => void) | null = null

// Android 的 ConnectivityManager.onCapabilitiesChanged 会在 WiFi 校验等场景对同一网络重复回调，
// 需要按「连通状态 + 连接类型」去重，只有真正的恢复信号才触发重连。null 表示尚未建立基线。
let _lastNetworkConnected: boolean | null = null
let _lastNetworkType: string | null = null

/** 具体连接类型才参与「类型变化」判定，避免 wifi↔unknown 抖动造成假恢复。 */
function isConcreteNetworkType(value: string | null): boolean {
  return value === 'wifi' || value === 'cellular'
}

export interface AppLifecycleCallbacks {
  onForeground?: () => void
  /**
   * 任意「网络可用」（connected:true）事件，包括底层重复回调。
   * 消费端在未连接时用它取消退避、立即重试；已连接时不应据此换代，避免重连风暴。
   */
  onNetworkAvailable?: () => void
  /** 真正的网络恢复/切换（不可用→可用，或具体连接类型变化）。 */
  onNetworkRecovery?: () => void
}

/** 派发「回到前台」：所有订阅者各自读状态，一个抛错不影响其它。 */
function dispatchForeground(): void {
  for (const listener of _foregroundListeners) {
    try {
      listener()
    } catch (err) {
      console.warn('[AppLifecycle] foreground listener error:', err)
    }
  }
}

function removeVisibilityHandlers(): void {
  if (_visibilitychangeHandler) {
    window.removeEventListener('visibilitychange', _visibilitychangeHandler)
    _visibilitychangeHandler = null
  }
  if (_pagehideHandler) {
    window.removeEventListener('pagehide', _pagehideHandler)
    _pagehideHandler = null
  }
  if (_pageshowHandler) {
    window.removeEventListener('pageshow', _pageshowHandler)
    _pageshowHandler = null
  }
}

/**
 * 注册「回到前台」来源，模块内只注册一次：Capacitor 走原生 resume，Web 走 visibilitychange。
 * 页面订阅和 initAppLifecycle 共用这一份来源，同一事件不会派发两次。
 */
function registerForegroundSource(): Promise<void> {
  if (_foregroundSourcePromise) return _foregroundSourcePromise

  _foregroundSourcePromise = (async () => {
    // ── 可见性打点（Web / Capacitor 都注册，全局一次）──
    // Web 的前台恢复由 visibilitychange 派发；Capacitor 的前台恢复走 resume，
    // 这里只记录时序，避免同一次回前台重复派发。
    _visibilitychangeHandler = () => {
      console.info(`[lifecycle] visibilitychange hidden=${document.hidden}`)
      if (!isCapacitor() && !document.hidden) dispatchForeground()
    }
    _pagehideHandler = () => console.info('[lifecycle] pagehide')
    _pageshowHandler = () => console.info('[lifecycle] pageshow')
    window.addEventListener('visibilitychange', _visibilitychangeHandler)
    window.addEventListener('pagehide', _pagehideHandler)
    window.addEventListener('pageshow', _pageshowHandler)

    if (!isCapacitor()) {
      _foregroundSourceReady = true
      return
    }

    try {
      // Android 的 appStateChange(false) 绑定 onStop，锁屏可能只经历 onPause/onResume。
      // resume 直接绑定 onResume，并由 Capacitor 保证仅在至少一次 pause 后触发。
      const { App } = await import('@capacitor/app')
      _listenerPromise = App.addListener('resume', dispatchForeground)
      _listenerHandle = await _listenerPromise
      _foregroundSourceReady = true
    } catch (err) {
      // 可见性打点已注册：注册失败重试前必须摘掉，否则重试会重复挂载、旧 handler 泄漏。
      removeVisibilityHandlers()
      _listenerPromise = null
      _listenerHandle = null
      console.warn('[AppLifecycle] failed to register resume listener:', err)
      throw err
    }
  })().catch((err) => {
    _foregroundSourcePromise = null
    throw err
  })

  return _foregroundSourcePromise
}

/**
 * 订阅「回到前台」。可多处订阅、互不影响；返回退订函数，组件卸载时调用。
 *
 * 来源与 initAppLifecycle 共用；页面先于客户端初始化挂载时，这里自己确保来源已注册。
 */
export function onForeground(listener: () => void): () => void {
  _foregroundListeners.add(listener)
  void registerForegroundSource().catch(() => {
    // 注册失败由 initAppLifecycle 记录日志并在下次初始化时重试；页面订阅不额外抛错。
  })
  return () => {
    _foregroundListeners.delete(listener)
  }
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

  // 前台回调也走同一个派发点，和页面订阅共享一份来源。
  if (callbacks.onForeground) _initForegroundOff = onForeground(callbacks.onForeground)

  try {
    await registerForegroundSource()
  } catch (err) {
    _initForegroundOff?.()
    _initForegroundOff = null
    if (_onlineHandler) {
      window.removeEventListener('online', _onlineHandler)
      _onlineHandler = null
    }
    _initialized = false
    throw err
  }

  if (!isCapacitor()) return

  try {
    // Android WebView 在部分真机上切换 Wi-Fi 时不会派发 window online，
    // 使用原生 Network 插件作为 Capacitor 环境的可靠网络状态来源。
    const { Network } = await import('@capacitor/network')
    _networkListenerPromise = Network.addListener(
      'networkStatusChange',
      ({ connected, connectionType }) => {
        const type = connectionType ?? null
        const previousConnected = _lastNetworkConnected
        const previousType = _lastNetworkType
        _lastNetworkConnected = connected
        _lastNetworkType = type
        if (!connected) return
        // 网络可用即上报（含重复事件）：未连接时用于取消退避、立即重试。
        callbacks.onNetworkAvailable?.()
        // 首个事件只建立基线，不触发重连（启动/恢复的重连由 connect/resume 负责）。
        if (previousConnected === null) return
        // 真正的恢复：从不可用变为可用，或具体连接类型发生变化。
        const recovered = previousConnected === false
        const switched =
          previousConnected === true &&
          isConcreteNetworkType(previousType) &&
          isConcreteNetworkType(type) &&
          previousType !== type
        if (!recovered && !switched) {
          console.debug('[AppLifecycle] duplicate network status: recovery suppressed', {
            connected,
            connectionType: type,
            previousConnectionType: previousType,
          })
          return
        }
        try {
          callbacks.onNetworkRecovery?.()
        } catch (err) {
          console.warn('[AppLifecycle] onNetworkRecovery callback error:', err)
        }
      },
    )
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

function removeForegroundSource(): void {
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
  removeVisibilityHandlers()
}

/** 清理 listener（用于测试或 HMR）。 */
export function disposeAppLifecycle(): void {
  _initForegroundOff?.()
  _initForegroundOff = null

  // 清理前台来源：已注册就同步摘掉；仍在注册中则等它完成后再摘。
  if (_foregroundSourceReady) {
    _foregroundSourceReady = false
    _foregroundSourcePromise = null
    removeForegroundSource()
  } else if (_foregroundSourcePromise) {
    _foregroundSourcePromise
      .then(() => {
        _foregroundSourceReady = false
        removeForegroundSource()
      })
      .catch(() => {
        /* ignore cleanup error */
      })
    _foregroundSourcePromise = null
  }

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
  if (_onlineHandler) {
    window.removeEventListener('online', _onlineHandler)
    _onlineHandler = null
  }

  _lastNetworkConnected = null
  _lastNetworkType = null
  _initialized = false
}
