import { useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { fileResourceKind } from '@/utils/file-resource-url'
import { dispositionForMediaType, type PreviewDisposition } from '@/utils/file-type'

export const MAX_TEXT_PREVIEW_SIZE = 2 * 1024 * 1024

/** 探测 fetch 的超时（Boss 定：30 秒，超时显示错误，无 fallback） */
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
      status: 'error'
      disposition: null
      content: null
      imageUrl: null
      fileSize: 0
      error: string
    }

/**
 * 预览面板内的统一探测与读取：一次签名 URL 获取 + 一次正文 GET。
 * 响应头到达后按 Server Content-Type 分流——markdown/text 消费同一响应渲染，
 * image 直接返回签名 URL 交给图片预览（不读 body），
 * external（含 text/html）取消 body 并转交 onExternal（缺省时退回外部打开），随后关闭预览面板。
 * 超时或读取失败停留在面板错误态，不做 fallback。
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

    const reportTooLarge = () => {
      if (!cancelled) {
        setState({
          status: 'error',
          disposition: null,
          content: null,
          imageUrl: null,
          fileSize: 0,
          error: '文件超过 2 MiB 文本预览上限',
        })
      }
    }

    async function load() {
      try {
        const client = getClient()
        if (!client) throw new Error('无法连接服务器，请稍后重试')
        if (!fileResourceKind(contentRef)) throw new Error('不支持的文件引用')

        // 单次签名 URL 获取；正文 GET 与后续外部打开复用同一 URL
        const { accessPath: url } = await client.file.createAccessUrl(contentRef)
        const response = await client.file.readAccess(url, controller.signal)
        window.clearTimeout(timeoutId)
        if (cancelled) return

        const disposition: PreviewDisposition = dispositionForMediaType(
          response.headers.get('content-type'),
        )
        if (disposition === 'external') {
          await response.body?.cancel().catch(() => undefined)
          if (!cancelled) {
            onExternalRef.current?.(url)
            onClose()
          }
          return
        }
        if (disposition === 'media') {
          await response.body?.cancel().catch(() => undefined)
          const mediaSize = Number.parseInt(response.headers.get('Content-Length') || '0', 10)
          if (!cancelled) {
            setState({
              status: 'ready',
              disposition: 'media',
              content: null,
              imageUrl: null,
              mediaUrl: url,
              mediaType: response.headers.get('content-type') ?? '',
              fileSize: Number.isFinite(mediaSize) ? mediaSize : 0,
            })
          }
          return
        }
        if (disposition === 'image') {
          await response.body?.cancel().catch(() => undefined)
          const imageSize = Number.parseInt(response.headers.get('Content-Length') || '0', 10)
          if (!cancelled) {
            setState({
              status: 'ready',
              disposition: 'image',
              content: null,
              imageUrl: url,
              fileSize: Number.isFinite(imageSize) ? imageSize : 0,
            })
          }
          return
        }

        const contentLength = Number.parseInt(response.headers.get('Content-Length') || '0', 10)
        if (contentLength > MAX_TEXT_PREVIEW_SIZE) {
          controller.abort()
          reportTooLarge()
          return
        }

        const reader = response.body?.getReader()
        if (!reader) {
          const content = await response.text()
          if (cancelled) return
          const fileSize = new Blob([content]).size
          if (fileSize > MAX_TEXT_PREVIEW_SIZE) {
            reportTooLarge()
            return
          }
          setState({ status: 'ready', disposition, content, imageUrl: null, fileSize })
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
            reportTooLarge()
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
