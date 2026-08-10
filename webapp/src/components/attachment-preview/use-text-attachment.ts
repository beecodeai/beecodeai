import { useEffect, useRef, useState } from 'react'

export const MAX_TEXT_PREVIEW_SIZE = 2 * 1024 * 1024
const FETCH_TIMEOUT_MS = 5_000

export type TextAttachmentState =
  | {
      url: string
      status: 'loading'
      content: null
      fileSize: 0
    }
  | {
      url: string
      status: 'ready'
      content: string
      fileSize: number
    }
  | {
      url: string
      status: 'too-large'
      content: null
      fileSize: number
    }

function loadingState(url: string): TextAttachmentState {
  return { url, status: 'loading', content: null, fileSize: 0 }
}

export function useTextAttachment(url: string, onFallback: () => void): TextAttachmentState {
  const fallbackRef = useRef(onFallback)
  fallbackRef.current = onFallback
  const [state, setState] = useState<TextAttachmentState>(() => loadingState(url))

  useEffect(() => {
    setState(loadingState(url))
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let cancelled = false

    const fallback = () => {
      if (!cancelled) fallbackRef.current()
    }
    const reportTooLarge = (fileSize: number) => {
      if (!cancelled) setState({ url, status: 'too-large', content: null, fileSize })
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
          reportTooLarge(contentLength)
          return
        }

        const reader = response.body?.getReader()
        if (!reader) {
          const content = await response.text()
          if (cancelled) return
          const fileSize = new Blob([content]).size
          if (fileSize > MAX_TEXT_PREVIEW_SIZE) {
            reportTooLarge(fileSize)
            return
          }
          setState({ url, status: 'ready', content, fileSize })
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
            reportTooLarge(fileSize)
            return
          }
          chunks.push(decoder.decode(value, { stream: true }))
        }
        chunks.push(decoder.decode())
        setState({ url, status: 'ready', content: chunks.join(''), fileSize })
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
  }, [url])

  return state.url === url ? state : loadingState(url)
}
