import { useEffect, useState } from 'react'
import { getClient } from '@/services/agent-client'

interface AttachmentImageProps {
  taskId?: string
  attachmentRef: string
  alt?: string
  enablePreview: boolean
  onPreview?: (url: string) => void
}

type ImageState =
  | { status: 'loading'; url: null }
  | { status: 'ready'; url: string }
  | { status: 'error'; url: null }

export function AttachmentImage({
  taskId,
  attachmentRef,
  alt,
  enablePreview,
  onPreview,
}: AttachmentImageProps) {
  const [state, setState] = useState<ImageState>({ status: 'loading', url: null })

  useEffect(() => {
    if (!taskId) {
      setState({ status: 'error', url: null })
      return
    }
    const controller = new AbortController()
    let objectUrl: string | null = null
    let cancelled = false
    void (async () => {
      try {
        const client = getClient()
        if (!client) throw new Error('Server client is not ready')
        const result = await client.attachment.read(taskId, attachmentRef, controller.signal)
        if (cancelled) return
        objectUrl = URL.createObjectURL(result.blob)
        setState({ status: 'ready', url: objectUrl })
      } catch {
        if (!cancelled) setState({ status: 'error', url: null })
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [taskId, attachmentRef])

  if (state.status !== 'ready') {
    return (
      <span className="text-sm text-muted-foreground" role="status">
        {state.status === 'loading' ? '图片加载中...' : '图片读取失败'}
      </span>
    )
  }

  const image = (
    <img
      src={state.url}
      alt={alt}
      className={`max-w-full h-auto rounded ${enablePreview ? 'cursor-pointer hover:opacity-80 transition-opacity' : ''}`}
      style={{ maxHeight: '200px' }}
    />
  )
  if (!enablePreview || !onPreview) return image
  return (
    <button
      type="button"
      className="not-prose p-0 border-0 bg-transparent"
      onClick={() => onPreview(state.url)}
    >
      {image}
    </button>
  )
}
