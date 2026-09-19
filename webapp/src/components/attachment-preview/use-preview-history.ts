import { useCallback, useEffect, useRef } from 'react'
import { isCapacitor } from '@/utils/platform'

export function usePreviewHistory(depth: number, onClose: () => void): () => void {
  const pushedDepthRef = useRef(0)
  const pushedHrefRef = useRef<string | null>(null)
  const ignoredPopRef = useRef(0)
  const mountedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const removeHistoryEntries = useCallback((count: number) => {
    if (count <= 0) return
    if (count === 1) window.history.back()
    else window.history.go(-count)
  }, [])

  const close = useCallback(() => {
    if (isCapacitor() && pushedDepthRef.current > 0) {
      pushedDepthRef.current -= 1
      ignoredPopRef.current += 1
      window.history.back()
    }
    onCloseRef.current()
  }, [])

  useEffect(() => {
    if (!isCapacitor() || depth <= 0) return
    while (pushedDepthRef.current < depth) {
      if (pushedDepthRef.current === 0) pushedHrefRef.current = window.location.href
      window.history.pushState({ attachmentPreview: pushedDepthRef.current + 1 }, '')
      pushedDepthRef.current += 1
    }

    const handlePopState = () => {
      if (ignoredPopRef.current > 0) {
        ignoredPopRef.current -= 1
        return
      }
      if (pushedDepthRef.current <= 0) return
      pushedDepthRef.current -= 1
      onCloseRef.current()
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [depth])

  useEffect(() => {
    if (depth <= 0) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) return
      // Visible drawers/dialogs above the attachment own their own Escape action.
      const hasVisibleDialog = Array.from(document.querySelectorAll('[role="dialog"]')).some(
        (element) => {
          const style = window.getComputedStyle(element)
          return style.display !== 'none' && style.visibility !== 'hidden'
        },
      )
      if (hasVisibleDialog) return
      event.preventDefault()
      close()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [close, depth])

  useEffect(() => {
    if (!isCapacitor()) return
    if (depth <= 0 && pushedDepthRef.current === 0) {
      ignoredPopRef.current = 0
      return
    }
    if (pushedDepthRef.current <= depth) return
    const removed = pushedDepthRef.current - depth
    pushedDepthRef.current = depth
    // 路由已切换（例如点击预览内的 mention）时，新 entry 已压栈，
    // 此时 history.back() 会撤销用户的跳转，因此只重置内部计数。
    if (pushedHrefRef.current === null || pushedHrefRef.current !== window.location.href) {
      ignoredPopRef.current = 0
      return
    }
    // A remaining preview listener will receive one popstate from history.go().
    // A fully cleared stack has no listener, so no ignored event can leak into a later reopen.
    ignoredPopRef.current = depth > 0 ? ignoredPopRef.current + 1 : 0
    removeHistoryEntries(removed)
  }, [depth, removeHistoryEntries])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (!isCapacitor()) return
      queueMicrotask(() => {
        if (mountedRef.current || pushedDepthRef.current <= 0) return
        const remaining = pushedDepthRef.current
        pushedDepthRef.current = 0
        ignoredPopRef.current = 0
        // 路由已切换时（例如预览内点 agent/repo/credential mention 导致本页卸载），
        // 新 entry 已压栈，history.back() 会撤销用户的跳转。
        if (pushedHrefRef.current === null || pushedHrefRef.current !== window.location.href) {
          return
        }
        removeHistoryEntries(remaining)
      })
    }
  }, [removeHistoryEntries])

  return close
}
