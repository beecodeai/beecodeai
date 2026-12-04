import { useCallback, useEffect, useRef, useState } from 'react'
import { hasLocalRuntime, type LocalViewerStatus, localRuntime } from '@/services/local-runtime'

/**
 * 虚拟屏幕 / 浏览器状态。
 *
 * 和本机状态同一个读法：进入页面、回到前台各读一次；只有浏览器「正在启动」按秒复查，
 * 启动结束就停。查看器打开时会自己再读一次，不依赖这里是否新鲜。
 */
export function useLocalViewerStatus(enabled = true) {
  const [status, setStatus] = useState<LocalViewerStatus | null>(null)
  const readRef = useRef<() => Promise<boolean>>(async () => false)

  useEffect(() => {
    if (!enabled || !hasLocalRuntime()) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const read = async (): Promise<boolean> => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (document.hidden) return false
      try {
        const next = await localRuntime.viewerStatus()
        if (cancelled) return false
        setStatus(next)
        if (next.browserState === 'starting') timer = setTimeout(() => void read(), 1_000)
        return true
      } catch {
        // 读不到就保留上一次的状态；首次失败时页面按未打开 / 不可用展示。
        return false
      }
    }

    readRef.current = read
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

  return { status, refresh }
}
