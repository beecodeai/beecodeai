import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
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
    const onVisible = () => {
      if (!document.hidden) void readRef.current()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      off()
      document.removeEventListener('visibilitychange', onVisible)
      readRef.current = async () => false
    }
  }, [enabled])

  const refresh = useCallback(() => readRef.current(), [])

  return { status, error, refresh }
}
