import { useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { fileResourceKind } from '@/utils/file-resource-url'
import { dispositionForMediaType, type PreviewDisposition } from '@/utils/file-type'

export const MAX_TEXT_PREVIEW_SIZE = 2 * 1024 * 1024

/** 元数据 HEAD / 正文 GET 的超时（Boss 定：30 秒，超时显示错误，无 fallback） */
const FETCH_TIMEOUT_MS = 30_000

export type TextAttachmentState =
  | { status: 'loading'; disposition: null; content: null; imageUrl: null; fileSize: 0 }
  | {
      status: 'ready'
      disposition: 'markdown' | 'text'
      content: string
      imageUrl: null
      fileSize: number
    }
  | {
      status: 'ready'
      disposition: 'image'
      content: null
      imageUrl: string
      fileSize: number
    }
  | {
      status: 'ready'
      disposition: 'media'
      content: null
      imageUrl: null
      mediaUrl: string
      mediaType: string
      fileSize: number
    }
  | {
      status: 'ready'
      disposition: 'html'
      content: null
      imageUrl: null
      htmlUrl: string
      fileSize: number
    }
  | {
      status: 'error'
      disposition: null
      content: null
      imageUrl: null
      fileSize: 0
      error: string
    }

/**
 * 预览面板内的元数据优先探测：一次签名 URL 获取 + 一次 HEAD 取 Content-Type/Length。
 * 响应头到达后按 Server Content-Type 分流——markdown/text 再发一次 GET 消费正文，
 * image/media 直接用签名 URL 渲染（零 body）。
 *
 * external、以及「文本/Markdown 超过 2 MiB 预览上限」，都转交调用方 onExternal
 * （由调用方决定操作，通常是文件 Sheet 的预览/下载），随后关闭预览；调用方未提供 onExternal 时仅关闭。
 * 超限不再进入错误态。超时或读取失败停留在面板错误态，不做 fallback。
 */
export function useTextAttachment(
  contentRef: string,
  onClose: () => void,
  onExternal?: (url: string) => void,
): TextAttachmentState {
  const onExternalRef = useRef(onExternal)
  onExternalRef.current = onExternal
  const [state, setState] = useState<TextAttachmentState>({
    status: 'loading',
    disposition: null,
    content: null,
    imageUrl: null,
    fileSize: 0,
  })

  useEffect(() => {
    setState({ status: 'loading', disposition: null, content: null, imageUrl: null, fileSize: 0 })
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let cancelled = false

    const handToExternal = (url: string) => {
      if (cancelled) return
      onExternalRef.current?.(url)
      onClose()
    }

    async function load() {
      try {
        const client = getClient()
        if (!client) throw new Error('无法连接服务器，请稍后重试')
        if (!fileResourceKind(contentRef)) throw new Error('不支持的文件引用')

        // 单次签名 URL 获取；元数据 HEAD 与后续正文 GET / 外部打开复用同一 URL
        const { accessPath: url } = await client.file.createAccessUrl(contentRef)
        const head = await client.file.headAccess(url, controller.signal)
        if (cancelled) return

        const disposition: PreviewDisposition = dispositionForMediaType(
          head.headers.get('content-type'),
        )
        if (disposition === 'external') {
          window.clearTimeout(timeoutId)
          handToExternal(url)
          return
        }
        if (disposition === 'media') {
          window.clearTimeout(timeoutId)
          const mediaSize = Number.parseInt(head.headers.get('Content-Length') || '0', 10)
          setState({
            status: 'ready',
            disposition: 'media',
            content: null,
            imageUrl: null,
            mediaUrl: url,
            mediaType: head.headers.get('content-type') ?? '',
            fileSize: Number.isFinite(mediaSize) ? mediaSize : 0,
          })
          return
        }
        if (disposition === 'html') {
          // 网页交给 App 内 iframe 流式渲染，不读正文、不受 2 MiB 文本上限约束。
          window.clearTimeout(timeoutId)
          const htmlSize = Number.parseInt(head.headers.get('Content-Length') || '0', 10)
          setState({
            status: 'ready',
            disposition: 'html',
            content: null,
            imageUrl: null,
            htmlUrl: url,
            fileSize: Number.isFinite(htmlSize) ? htmlSize : 0,
          })
          return
        }
        if (disposition === 'image') {
          window.clearTimeout(timeoutId)
          const imageSize = Number.parseInt(head.headers.get('Content-Length') || '0', 10)
          setState({
            status: 'ready',
            disposition: 'image',
            content: null,
            imageUrl: url,
            fileSize: Number.isFinite(imageSize) ? imageSize : 0,
          })
          return
        }

        const contentLength = Number.parseInt(head.headers.get('Content-Length') || '0', 10)
        if (Number.isFinite(contentLength) && contentLength > MAX_TEXT_PREVIEW_SIZE) {
          window.clearTimeout(timeoutId)
          handToExternal(url)
          return
        }

        const response = await client.file.readAccess(url, controller.signal)
        window.clearTimeout(timeoutId)
        if (cancelled) return

        const reader = response.body?.getReader()
        if (!reader) {
          const content = await response.text()
          if (cancelled) return
          if (new Blob([content]).size > MAX_TEXT_PREVIEW_SIZE) {
            handToExternal(url)
            return
          }
          setState({
            status: 'ready',
            disposition,
            content,
            imageUrl: null,
            fileSize: new Blob([content]).size,
          })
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
            handToExternal(url)
            return
          }
          chunks.push(decoder.decode(value, { stream: true }))
        }
        chunks.push(decoder.decode())
        setState({
          status: 'ready',
          disposition,
          content: chunks.join(''),
          imageUrl: null,
          fileSize,
        })
      } catch (error) {
        window.clearTimeout(timeoutId)
        if (!cancelled) {
          const isWorkfile = fileResourceKind(contentRef) === 'workfile'
          setState({
            status: 'error',
            disposition: null,
            content: null,
            imageUrl: null,
            fileSize: 0,
            error:
              error instanceof Error && error.name === 'AbortError'
                ? '文件读取超时，请稍后重试'
                : isWorkfile
                  ? '工作区文件当前不可用'
                  : errorText(error, '文件读取失败'),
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
  }, [contentRef, onClose])

  return state
}
