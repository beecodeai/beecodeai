import { useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { fileResourceKind } from '@/utils/file-resource-url'
import {
  dispositionForMediaType,
  isOfficeDisposition,
  type PreviewDisposition,
} from '@/utils/file-type'

export const MAX_TEXT_PREVIEW_SIZE = 2 * 1024 * 1024

/** 表格 / Office 预览上限：超过则转下载（纯 JS 解析大文件会卡顿/内存紧张）。 */
export const MAX_OFFICE_PREVIEW_SIZE = 10 * 1024 * 1024

/** 正文 GET 的超时（Boss 定：30 秒，超时显示错误，无 fallback） */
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
      status: 'ready'
      disposition: 'pdf'
      content: null
      imageUrl: null
      pdfUrl: string
      fileSize: number
    }
  | {
      status: 'ready'
      disposition: 'spreadsheet' | 'delimited' | 'docx' | 'doc' | 'pptx'
      content: null
      imageUrl: null
      officeUrl: string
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

/** 应用内表格 / Office 文档渲染入口的状态。 */
export type OfficeTextAttachmentState = Extract<
  TextAttachmentState,
  { disposition: 'spreadsheet' | 'delimited' | 'docx' | 'doc' | 'pptx' }
>

/**
 * Office 状态收窄。必须作用在整个状态对象上：作用在属性或解构变量上时，
 * TS 不会把父对象收窄，访问 officeUrl 会报 TS2339。
 */
export function isOfficeState(a: TextAttachmentState): a is OfficeTextAttachmentState {
  return a.status === 'ready' && isOfficeDisposition(a.disposition)
}

/**
 * 预览面板内的元数据优先探测：一次签名 URL 获取（createAccessUrl）+ 一次元数据查询（getMetadata）。
 *
 * 元数据走普通 RPC，失败时带回服务端稳定 code 与文案；不再用二进制 HEAD——HEAD 没有响应体，
 * 客户端读不到服务端的 {code,message}，只能兜底成无法区分的 HttpError。
 * 按 Server 返回的 mediaType 分流：markdown/text 再发一次 GET 消费正文，
 * image/media/html/pdf 直接用签名 URL 渲染（零 body）。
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

        // 签名 URL 供正文 GET / 外部打开复用；元数据走普通 RPC，失败带稳定错误码
        const { accessPath: url } = await client.file.createAccessUrl(contentRef)
        const metadata = await client.file.getMetadata(contentRef)
        if (cancelled) return

        const disposition: PreviewDisposition = dispositionForMediaType(metadata.mediaType)
        if (disposition === 'external') {
          window.clearTimeout(timeoutId)
          handToExternal(url)
          return
        }
        if (disposition === 'media') {
          window.clearTimeout(timeoutId)
          setState({
            status: 'ready',
            disposition: 'media',
            content: null,
            imageUrl: null,
            mediaUrl: url,
            mediaType: metadata.mediaType,
            fileSize: metadata.sizeBytes,
          })
          return
        }
        if (disposition === 'html') {
          // 网页交给 App 内 iframe 流式渲染，不读正文、不受 2 MiB 文本上限约束。
          window.clearTimeout(timeoutId)
          setState({
            status: 'ready',
            disposition: 'html',
            content: null,
            imageUrl: null,
            htmlUrl: url,
            fileSize: metadata.sizeBytes,
          })
          return
        }
        if (disposition === 'pdf') {
          // PDF 交给内置 PDF.js：不读正文，PDF.js 按需从签名 URL 取数（Server 支持 Range / CORS）。
          window.clearTimeout(timeoutId)
          setState({
            status: 'ready',
            disposition: 'pdf',
            content: null,
            imageUrl: null,
            pdfUrl: url,
            fileSize: metadata.sizeBytes,
          })
          return
        }
        if (isOfficeDisposition(disposition)) {
          // 表格 / Office 预览：不读正文，交给懒加载渲染器按签名 URL 取数；超过上限转下载。
          window.clearTimeout(timeoutId)
          if (metadata.sizeBytes > MAX_OFFICE_PREVIEW_SIZE) {
            handToExternal(url)
            return
          }
          setState({
            status: 'ready',
            disposition,
            content: null,
            imageUrl: null,
            officeUrl: url,
            fileSize: metadata.sizeBytes,
          })
          return
        }
        if (disposition === 'image') {
          window.clearTimeout(timeoutId)
          setState({
            status: 'ready',
            disposition: 'image',
            content: null,
            imageUrl: url,
            fileSize: metadata.sizeBytes,
          })
          return
        }

        if (metadata.sizeBytes > MAX_TEXT_PREVIEW_SIZE) {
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
          setState({
            status: 'error',
            disposition: null,
            content: null,
            imageUrl: null,
            fileSize: 0,
            error:
              error instanceof Error && error.name === 'AbortError'
                ? '文件读取超时，请稍后重试'
                : errorText(error),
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
