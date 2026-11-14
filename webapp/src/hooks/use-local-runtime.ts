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
  const readRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    if (!enabled || !hasLocalRuntime()) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const read = () => {
      timer = null
      if (document.hidden) return
      void localRuntime
        .status()
        .then((next) => {
          if (cancelled) return
          setStatus(next)
          setError(null)
          // 唯一保留的轮询：启动中的状态行与进度要跟着原生变，结束就停。
          if (next.server.state === 'installing') timer = setTimeout(read, 1000)
        })
        .catch((cause) => {
          if (cancelled) return
          setError(errorText(cause))
        })
    }

    readRef.current = () => {
      if (timer) clearTimeout(timer)
      read()
    }
    read()

    const onVisible = () => {
      if (!document.hidden) readRef.current()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      readRef.current = () => undefined
    }
  }, [enabled])

  const refresh = useCallback(() => {
    readRef.current()
  }, [])

  return { status, error, refresh }
}
