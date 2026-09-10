import { useEffect, useState } from 'react'
import { fileResourceKind } from '@/utils/file-resource-url'

export const MAX_TEXT_PREVIEW_SIZE = 2 * 1024 * 1024

export type TextAttachmentState =
  | { status: 'loading'; content: null; fileSize: 0 }
  | { status: 'ready'; content: string; fileSize: number }
  | { status: 'error'; content: null; fileSize: 0; error: string }

interface TextAttachmentSource {
  /** canonical 文件引用（mention://attachment/... 或 mention://workfile/...）。 */
  ref: string
  /** 点击探测阶段已发起的响应，预览面板直接消费同一响应，不重复请求。 */
  response: Response
  /** 面板卸载时用于取消正文读取。 */
  abort: AbortController
}

function loadingState(): TextAttachmentState {
  return { status: 'loading', content: null, fileSize: 0 }
}

export function useTextAttachment(source: TextAttachmentSource): TextAttachmentState {
  const { ref, response, abort } = source
  const [state, setState] = useState<TextAttachmentState>(loadingState)

  useEffect(() => {
    setState(loadingState())
    let cancelled = false

    const reportTooLarge = () => {
      if (!cancelled) {
        setState({
          status: 'error',
          content: null,
          fileSize: 0,
          error: '文件超过 2 MiB 文本预览上限',
        })
      }
    }

    async function load() {
      try {
        if (fileResourceKind(ref) === null) throw new Error('不支持的文件引用')
        if (cancelled) return

        const contentLength = Number.parseInt(response.headers.get('Content-Length') || '0', 10)
        if (contentLength > MAX_TEXT_PREVIEW_SIZE) {
          abort.abort()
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
          setState({ status: 'ready', content, fileSize })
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
        setState({ status: 'ready', content: chunks.join(''), fileSize })
      } catch (error) {
        if (!cancelled) {
          setState({
            status: 'error',
            content: null,
            fileSize: 0,
            error:
              fileResourceKind(ref) === 'workfile'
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
      abort.abort()
    }
  }, [ref, response, abort])

  return state
}
