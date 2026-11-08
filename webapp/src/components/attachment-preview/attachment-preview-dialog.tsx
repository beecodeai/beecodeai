import * as DialogPrimitive from '@radix-ui/react-dialog'
import { AttachmentPreviewContent } from './attachment-preview-content'
import type { AttachmentPreviewTarget } from './types'
import { usePreviewHistory } from './use-preview-history'

interface AttachmentPreviewDialogProps {
  target: AttachmentPreviewTarget | null
  onClose: () => void
  nested?: boolean
}

export function AttachmentPreviewDialog({ target, onClose, nested }: AttachmentPreviewDialogProps) {
  const closePreview = usePreviewHistory(target === null ? 0 : 1, onClose)
  const title =
    target?.kind === 'text'
      ? target.filename
      : target?.kind === 'mermaid' || target?.kind === 'svg'
        ? target.title
        : target?.kind === 'url'
          ? (target.label ?? target.url)
          : (target?.filename ?? target?.alt ?? '图片预览')

  return (
    <DialogPrimitive.Root open={target !== null} onOpenChange={(open) => !open && closePreview()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-background" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed inset-0 z-50 flex min-h-0 flex-col overflow-hidden bg-background outline-none"
          onPointerDownOutside={(event) => event.preventDefault()}
          style={
            {
              '--preview-safe-top': 'var(--safe-area-top)',
            } as React.CSSProperties
          }
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          {target && (
            <AttachmentPreviewContent target={target} onClose={closePreview} nested={nested} />
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
