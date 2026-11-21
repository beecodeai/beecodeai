import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { hasLocalRuntime, type LocalRuntimeStatus, localRuntime } from '@/services/local-runtime'

/**
 * 本机控制面状态。
 *
 * 不整页轮询：进入页面读一次、每次操作后读一次、回到前台读一次；
 * 只有「启动中」按秒读（进度和状态行要跟着原生变），结束即停。
 */
export function useLocalRuntimeStatus(enabled = true) {
  const [status, setStatus] = useState<LocalRuntimeStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const readRef = useRef<() => Promise<boolean>>(async () => false)

  useEffect(() => {
    if (!enabled || !hasLocalRuntime()) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const read = async (): Promise<boolean> => {
      timer = null
      if (document.hidden) return false
      try {
        const next = await localRuntime.status()
        if (cancelled) return false
        setStatus(next)
        setError(null)
        // 唯一保留的轮询：启动中的状态行与进度要跟着原生变，结束就停。
        if (next.server.state === 'installing') timer = setTimeout(() => void read(), 1000)
        return true
      } catch (cause) {
        if (cancelled) return false
        setError(errorText(cause))
        return false
      }
    }

    readRef.current = async () => {
      if (timer) clearTimeout(timer)
      return read()
    }
    void read()

    const onVisible = () => {
      if (!document.hidden) void readRef.current()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      readRef.current = async () => false
    }
  }, [enabled])

  const refresh = useCallback(() => readRef.current(), [])

  return { status, error, refresh }
}
