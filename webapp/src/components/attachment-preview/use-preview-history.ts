import { useCallback, useEffect, useRef } from 'react'
import { isCapacitor } from '@/utils/platform'

export function usePreviewHistory(open: boolean, onClose: () => void): () => void {
  const pushedRef = useRef(false)
  const mountedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const close = useCallback(() => {
    if (isCapacitor() && pushedRef.current) {
      pushedRef.current = false
      window.history.back()
    }
    onCloseRef.current()
  }, [])

  useEffect(() => {
    if (!isCapacitor() || !open) return
    if (!pushedRef.current) {
      window.history.pushState({ attachmentPreview: true }, '')
      pushedRef.current = true
    }

    const handlePopState = () => {
      if (!pushedRef.current) return
      pushedRef.current = false
      onCloseRef.current()
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [open])

  useEffect(() => {
    if (!isCapacitor() || open || !pushedRef.current) return
    pushedRef.current = false
    window.history.back()
  }, [open])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (!isCapacitor()) return
      queueMicrotask(() => {
        if (mountedRef.current || !pushedRef.current) return
        pushedRef.current = false
        window.history.back()
      })
    }
  }, [])

  return close
}
