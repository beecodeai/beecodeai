import { useCallback, useEffect, useRef } from 'react'
import { isCapacitor } from '@/utils/platform'

export function usePreviewHistory(depth: number, onClose: () => void): () => void {
  const pushedDepthRef = useRef(0)
  const ignoredPopRef = useRef(0)
  const mountedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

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
    if (depth <= 0) {
      pushedDepthRef.current = 0
      ignoredPopRef.current = 0
      return
    }
    if (pushedDepthRef.current <= depth) return
    pushedDepthRef.current = depth
  }, [depth])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (!isCapacitor()) return
      queueMicrotask(() => {
        if (mountedRef.current || pushedDepthRef.current <= 0) return
        const remaining = pushedDepthRef.current
        pushedDepthRef.current = 0
        for (let index = 0; index < remaining; index += 1) window.history.back()
      })
    }
  }, [])

  return close
}
