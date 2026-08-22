import { useEffect, useState } from 'react'
import { getClient } from '@/services/agent-client'
import { fileResourceKind } from '@/utils/file-resource-url'

export const MAX_TEXT_PREVIEW_SIZE = 2 * 1024 * 1024
const FETCH_TIMEOUT_MS = 5_000

export type TextAttachmentState =
  | { contentRef: string; status: 'loading'; content: null; fileSize: 0 }
  | { contentRef: string; status: 'ready'; content: string; fileSize: number }
  | { contentRef: string; status: 'too-large'; content: null; fileSize: number }
  | { contentRef: string; status: 'error'; content: null; fileSize: 0; error: string }

function loadingState(contentRef: string): TextAttachmentState {
  return { contentRef, status: 'loading', content: null, fileSize: 0 }
}

export function useTextAttachment(contentRef: string): TextAttachmentState {
  const [state, setState] = useState<TextAttachmentState>(() => loadingState(contentRef))

  useEffect(() => {
    setState(loadingState(contentRef))
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let cancelled = false

    const reportTooLarge = (fileSize: number) => {
      if (!cancelled) setState({ contentRef, status: 'too-large', content: null, fileSize })
    }

    async function load() {
      try {
        const client = getClient()
        if (!client) throw new Error('Server client is not ready')
        const kind = fileResourceKind(contentRef)
        if (!kind) throw new Error('不支持的文件引用')
        const response = await client[kind].read(contentRef, controller.signal)
        window.clearTimeout(timeoutId)
        if (cancelled) return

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
          setState({ contentRef, status: 'ready', content, fileSize })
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
        setState({ contentRef, status: 'ready', content: chunks.join(''), fileSize })
      } catch (error) {
        window.clearTimeout(timeoutId)
        if (!cancelled) {
          setState({
            contentRef,
            status: 'error',
            content: null,
            fileSize: 0,
            error:
              fileResourceKind(contentRef) === 'workfile'
                ? '工作区文件当前不可用'
                : error instanceof Error
                  ? error.message
                  : String(error),
          })
        }
      }
    }

    void load()
    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
      controller.abort()
    }
  }, [contentRef])

  return state.contentRef === contentRef ? state : loadingState(contentRef)
}
