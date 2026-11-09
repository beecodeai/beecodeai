import { SvgPreviewContent } from '@/components/chat/svg-preview-modal'
import { AttachmentPreviewToolbar } from './attachment-preview-toolbar'

interface MermaidPreviewContentProps {
  svgContent: string
  title: string
  onClose: () => void
  nested?: boolean
}

export function MermaidPreviewContent({
  svgContent,
  title,
  onClose,
  nested,
}: MermaidPreviewContentProps) {
  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      <AttachmentPreviewToolbar title={title} onClose={onClose} nested={nested} tone="white" />
      <div data-capture-region className="min-h-0 flex-1">
        <SvgPreviewContent svgContent={svgContent} onClose={onClose} />
      </div>
    </div>
  )
}
