import { useEffect, useState } from 'react'

export const MAX_TEXT_PREVIEW_SIZE = 100 * 1024
const FETCH_TIMEOUT_MS = 5_000

interface TextAttachmentState {
  loading: boolean
  content: string | null
  fileSize: number
}

export function useTextAttachment(url: string, onFallback: () => void): TextAttachmentState {
  const [state, setState] = useState<TextAttachmentState>({
    loading: true,
    content: null,
    fileSize: 0,
  })

  useEffect(() => {
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let cancelled = false

    const fallback = () => {
      if (!cancelled) onFallback()
    }

    async function load() {
      try {
        const response = await fetch(url, { signal: controller.signal })
        window.clearTimeout(timeoutId)
        if (cancelled) return
        if (!response.ok) {
          fallback()
          return
        }

        const contentLength = Number.parseInt(response.headers.get('Content-Length') || '0', 10)
        if (contentLength > MAX_TEXT_PREVIEW_SIZE) {
          controller.abort()
          fallback()
          return
        }

        const reader = response.body?.getReader()
        if (!reader) {
          const content = await response.text()
          if (cancelled) return
          const fileSize = new Blob([content]).size
          if (fileSize > MAX_TEXT_PREVIEW_SIZE) {
            fallback()
            return
          }
          setState({ loading: false, content, fileSize })
          return
        }

        const decoder = new TextDecoder()
        const chunks: string[] = []
        let fileSize = 0
        while (true) {
          const { done, value } = await reader.read()
          if (cancelled) return
          if (done) break
          fileSize += value.length
          if (fileSize > MAX_TEXT_PREVIEW_SIZE) {
            await reader.cancel()
            fallback()
            return
          }
          chunks.push(decoder.decode(value, { stream: true }))
        }
        chunks.push(decoder.decode())
        setState({ loading: false, content: chunks.join(''), fileSize })
      } catch {
        window.clearTimeout(timeoutId)
        fallback()
      }
    }

    void load()
    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
      controller.abort()
    }
  }, [url, onFallback])

  return state
}
