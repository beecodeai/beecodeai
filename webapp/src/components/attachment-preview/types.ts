export interface TextAttachmentInfo {
  attachmentSrc: string
  filename: string
  typeFilename: string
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
  | {
      kind: 'mermaid'
      svgContent: string
      title: string
    }
  | {
      kind: 'svg'
      svgContent: string
      title: string
    }
  | {
      kind: 'url'
      /** 链接原始地址，直接作为 iframe 的 src。 */
      url: string
      /** Markdown 锚文本，用作标题区主标题；缺失时标题区只用域名。 */
      label?: string
    }

/**
 * 图片预览目标 + 稳定图库 key。
 *
 * 图库项会被直接替换为某层预览的 target，因此必须保留 `kind: 'image'` 判别字段。
 * 任务级图库与附件正文图库共用这一种类型。
 */
export type ImageGalleryItem = Extract<AttachmentPreviewTarget, { kind: 'image' }> & {
  galleryKey: string
}

/**
 * 请求上层预览宿主打开目标。图片目标可带上层自己的图库（如附件正文内的图片序列），
 * 供宿主计算上一篇/下一篇的位置；省略时沿用宿主当前上下文（如任务级图库）。
 */
export type AttachmentPreviewRequestHandler = (
  target: AttachmentPreviewTarget,
  context?: { gallery?: ImageGalleryItem[] },
) => void
