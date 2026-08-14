import { useEffect, useState } from 'react'
import { getClient } from '@/services/agent-client'

export const MAX_TEXT_PREVIEW_SIZE = 2 * 1024 * 1024
const FETCH_TIMEOUT_MS = 5_000

export type TextAttachmentState =
  | { key: string; status: 'loading'; content: null; fileSize: 0 }
  | { key: string; status: 'ready'; content: string; fileSize: number }
  | { key: string; status: 'too-large'; content: null; fileSize: number }
  | { key: string; status: 'error'; content: null; fileSize: 0; error: string }

function loadingState(key: string): TextAttachmentState {
  return { key, status: 'loading', content: null, fileSize: 0 }
}

export function useTextAttachment(taskId: string, contentRef: string): TextAttachmentState {
  const key = `${taskId}\0${contentRef}`
  const [state, setState] = useState<TextAttachmentState>(() => loadingState(key))

  useEffect(() => {
    setState(loadingState(key))
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let cancelled = false

    async function load() {
      try {
        const client = getClient()
        if (!client) throw new Error('Server client is not ready')
        const result = await client.attachment.read(taskId, contentRef, controller.signal)
        window.clearTimeout(timeoutId)
        if (cancelled) return
        if (result.sizeBytes > MAX_TEXT_PREVIEW_SIZE) {
          setState({ key, status: 'too-large', content: null, fileSize: result.sizeBytes })
          return
        }
        setState({
          key,
          status: 'ready',
          content: await result.blob.text(),
          fileSize: result.sizeBytes,
        })
      } catch (error) {
        window.clearTimeout(timeoutId)
        if (!cancelled) {
          setState({
            key,
            status: 'error',
            content: null,
            fileSize: 0,
            error: error instanceof Error ? error.message : String(error),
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
  }, [key, taskId, contentRef])

  return state.key === key ? state : loadingState(key)
}
