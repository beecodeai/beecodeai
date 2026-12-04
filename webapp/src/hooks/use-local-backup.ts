import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { onForeground } from '@/services/app-lifecycle'
import { hasLocalRuntime, type LocalBackupStatus, localRuntime } from '@/services/local-runtime'

/**
 * 一键导出的状态。
 *
 * 和本机状态一样不做整页轮询：进入页面读一次、回到前台读一次，
 * 导出中靠原生 backupProgress / backupResult 事件推进度。
 */
export function useLocalBackupStatus(enabled = true) {
  const [status, setStatus] = useState<LocalBackupStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const readRef = useRef<() => Promise<boolean>>(async () => false)

  useEffect(() => {
    if (!enabled || !hasLocalRuntime()) return
    let cancelled = false

    const read = async (): Promise<boolean> => {
      try {
        const next = await localRuntime.backupStatus()
        if (cancelled) return false
        setStatus(next)
        setError(null)
        return true
      } catch (cause) {
        if (!cancelled) setError(errorText(cause))
        return false
      }
    }

    readRef.current = read
    void read()

    const off = localRuntime.onBackupChange((next) => {
      if (!cancelled) setStatus(next)
    })
    // 回到前台读一次：Capacitor 走原生 resume，Web 走 visibilitychange。
    const offForeground = onForeground(() => {
      void readRef.current()
    })
    return () => {
      cancelled = true
      off()
      offForeground()
      readRef.current = async () => false
    }
  }, [enabled])

  const refresh = useCallback(() => readRef.current(), [])

  return { status, error, refresh }
}
