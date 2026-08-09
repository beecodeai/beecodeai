import * as DialogPrimitive from '@radix-ui/react-dialog'
import { openAttachment } from '@/utils/open-link'
import { AttachmentPreviewContent } from './attachment-preview-content'
import type { AttachmentPreviewTarget } from './types'
import { usePreviewHistory } from './use-preview-history'

interface AttachmentPreviewDialogProps {
  target: AttachmentPreviewTarget | null
  onClose: () => void
}

export function AttachmentPreviewDialog({ target, onClose }: AttachmentPreviewDialogProps) {
  const closePreview = usePreviewHistory(target !== null, onClose)
  const title = target?.kind === 'text' ? target.filename : (target?.alt ?? '图片预览')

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
              '--preview-safe-right': 'var(--safe-area-right)',
            } as React.CSSProperties
          }
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          {target && (
            <AttachmentPreviewContent
              target={target}
              onClose={closePreview}
              onFallback={() => {
                closePreview()
                if (target.kind === 'text') void openAttachment(target.url)
              }}
            />
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
