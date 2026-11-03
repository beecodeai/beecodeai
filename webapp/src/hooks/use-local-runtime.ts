import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { hasLocalRuntime, type LocalRuntimeStatus, localRuntime } from '@/services/local-runtime'

/** 本机控制面状态：页面可见时每秒读取一次，和改造前的原生控制面同频。 */
export function useLocalRuntimeStatus(enabled = true) {
  const [status, setStatus] = useState<LocalRuntimeStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const tickRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    if (!enabled || !hasLocalRuntime()) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = () => {
      timer = null
      if (document.hidden) {
        timer = setTimeout(tick, 1000)
        return
      }
      void localRuntime
        .status()
        .then((next) => {
          if (cancelled) return
          setStatus(next)
          setError(null)
        })
        .catch((cause) => {
          if (cancelled) return
          setError(errorText(cause))
        })
        .finally(() => {
          if (!cancelled) timer = setTimeout(tick, 1000)
        })
    }
    tickRef.current = () => {
      if (timer) clearTimeout(timer)
      tick()
    }
    tick()
    const onVisible = () => {
      if (!document.hidden) tickRef.current()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      tickRef.current = () => undefined
    }
  }, [enabled])

  const refresh = useCallback(() => {
    tickRef.current()
  }, [])

  return { status, error, refresh }
}
