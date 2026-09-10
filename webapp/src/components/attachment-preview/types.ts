export interface TextAttachmentInfo {
  attachmentSrc: string
  filename: string
  typeFilename: string
  /** 点击探测阶段已发起的响应，预览面板直接消费同一响应，不重复请求。 */
  response: Response
  /** 面板卸载时取消正文读取。 */
  abort: AbortController
  /** Server Content-Type 分流结果：markdown 专用渲染，text 文本/代码预览。 */
  mode: 'markdown' | 'text'
}

export type AttachmentPreviewTarget =
  | {
      kind: 'image'
      url: string
      attachmentSrc?: string
      filename?: string
      alt?: string
      galleryKey?: string
      fileAccessPaths?: Record<string, string>
    }
  | ({ kind: 'text' } & TextAttachmentInfo)

export type AttachmentPreviewRequestHandler = (target: AttachmentPreviewTarget) => void
