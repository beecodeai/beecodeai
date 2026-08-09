import type { MarkdownAttachmentInfo } from '@/components/markdown/markdown-content'

export type AttachmentPreviewTarget =
  | { kind: 'image'; url: string; alt?: string }
  | ({ kind: 'text' } & MarkdownAttachmentInfo)

export type AttachmentPreviewRequestHandler = (target: AttachmentPreviewTarget) => void
