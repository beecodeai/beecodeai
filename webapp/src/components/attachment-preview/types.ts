export interface TextAttachmentInfo {
  taskId: string
  attachmentSrc: string
  filename: string
  typeFilename: string
}

export type AttachmentPreviewTarget =
  | { kind: 'image'; url: string; taskId?: string; attachmentSrc?: string; alt?: string }
  | ({ kind: 'text' } & TextAttachmentInfo)

export type AttachmentPreviewRequestHandler = (target: AttachmentPreviewTarget) => void
