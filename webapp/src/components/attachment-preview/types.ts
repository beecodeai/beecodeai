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

export type AttachmentPreviewRequestHandler = (target: AttachmentPreviewTarget) => void
