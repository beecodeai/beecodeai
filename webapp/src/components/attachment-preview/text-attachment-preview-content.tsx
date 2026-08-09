import { ArrowLeft } from 'lucide-react'
import { useCallback } from 'react'
import { getPreviewType } from '@/utils/file-type'
import type { AttachmentPreviewTarget } from './types'
import { useTextAttachment } from './use-text-attachment'

interface TextAttachmentPreviewContentProps {
  target: Extract<AttachmentPreviewTarget, { kind: 'text' }>
  onClose: () => void
  onFallback: () => void
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  return `${(bytes / 1024).toFixed(1)}KB`
}

export function TextAttachmentPreviewContent({
  target,
  onClose,
  onFallback,
}: TextAttachmentPreviewContentProps) {
  const stableFallback = useCallback(onFallback, [onFallback])
  const { loading, content, fileSize } = useTextAttachment(target.url, stableFallback)
  const previewType = getPreviewType(target.typeFilename)

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-background px-3 py-2">
        <button
          type="button"
          onClick={onClose}
          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-slate-100 transition-all hover:bg-slate-200 active:scale-95"
          aria-label="关闭预览"
        >
          <ArrowLeft size={18} className="text-slate-700" />
        </button>
        <span className="min-w-0 flex-1 truncate text-center text-sm font-medium">
          {target.filename}
          {fileSize > 0 && (
            <span className="ml-1.5 font-normal text-muted-foreground">{formatSize(fileSize)}</span>
          )}
        </span>
        <span className="size-9 shrink-0" aria-hidden="true" />
      </div>
      {loading ? (
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          加载中...
        </div>
      ) : (
        <pre
          className="flex-1 overflow-auto whitespace-pre-wrap break-words p-4 font-mono text-sm"
          data-preview-type={previewType}
        >
          {content}
        </pre>
      )}
    </div>
  )
}
