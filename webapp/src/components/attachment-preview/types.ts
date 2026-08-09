export interface TextAttachmentInfo {
  attachmentSrc: string
  url: string
  filename: string
  typeFilename: string
}

export type AttachmentPreviewTarget =
  | { kind: 'image'; url: string; alt?: string }
  | ({ kind: 'text' } & TextAttachmentInfo)

export type AttachmentPreviewRequestHandler = (target: AttachmentPreviewTarget) => void
