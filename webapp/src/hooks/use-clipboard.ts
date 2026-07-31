/**
 * useClipboard — 统一剪贴板复制 Hook
 *
 * 封装跨平台的可靠剪贴板写操作：
 * - Web 桌面端：copy-to-clipboard（Clipboard API → execCommand 降级 → prompt 兜底）
 * - Android 端：@capacitor/clipboard（原生系统剪贴板）
 *
 * 使用方式：
 *   const { copy, copied } = useClipboard()
 *   await copy('要复制的文本')
 *   // copied 自动变为 true，1.5s 后重置
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { isCapacitor } from '@/utils/platform'

/** copied 状态保持时长（ms） */
const COPIED_DURATION = 1500

export function useClipboard(): {
  copy: (text: string) => Promise<boolean>
  copied: boolean
} {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout>>(null)
  const mountedRef = useRef(true)

  // 卸载时清理定时器，防止 setState on unmounted component
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const copyFn = useCallback(async (text: string) => {
    // 清理之前的定时器
    if (timerRef.current) clearTimeout(timerRef.current)

    try {
      if (isCapacitor()) {
        // Android 原生优先：使用 Capacitor Clipboard 插件
        try {
          const { Clipboard } = await import('@capacitor/clipboard')
          await Clipboard.write({ string: text })
        } catch (nativeErr) {
          console.warn('[useClipboard] Capacitor clipboard failed, falling back to web:', nativeErr)
          // 原生失败降级到 Web copy-to-clipboard
          const clipboardCopy = (await import('copy-to-clipboard')).default
          const success = await clipboardCopy(text)
          if (!success) {
            throw new Error('复制失败：所有方案均不可用')
          }
        }
      } else {
        // Web 桌面端：使用 copy-to-clipboard（含 execCommand 降级）
        const clipboardCopy = (await import('copy-to-clipboard')).default
        const success = await clipboardCopy(text)
        if (!success) {
          throw new Error('复制失败：所有方案均不可用')
        }
      }

      if (mountedRef.current) {
        setCopied(true)
        timerRef.current = setTimeout(() => {
          if (mountedRef.current) setCopied(false)
        }, COPIED_DURATION)
      }
      return true
    } catch (e) {
      console.warn('[useClipboard] copy failed:', e)
      toast.error('复制失败')
      return false
    }
  }, [])

  return { copy: copyFn, copied }
}
