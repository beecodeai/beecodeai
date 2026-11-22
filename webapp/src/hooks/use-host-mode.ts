import { useEffect, useState } from 'react'
import { hasLocalRuntime, type LocalHostMode, localRuntime } from '@/services/local-runtime'

/**
 * 这台手机的用法（内置服务器 / 接入已有服务器）。
 *
 * 只给「需要按用法改展示」的页面用（例如关于页在接入模式下不显示本机服务）；
 * 本机页自己从 status 里读，不重复请求。
 */
export function useHostMode(): LocalHostMode | null {
  const [mode, setMode] = useState<LocalHostMode | null>(null)
  useEffect(() => {
    if (!hasLocalRuntime()) return
    let cancelled = false
    void (async () => {
      try {
        const status = await localRuntime.status()
        if (!cancelled) setMode(status.mode)
      } catch {
        // 读不到用法就按默认（服务器）展示；这里不打扰用户。
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])
  return mode
}
