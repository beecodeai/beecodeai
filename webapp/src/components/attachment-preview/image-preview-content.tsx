import * as PopoverPrimitive from '@radix-ui/react-popover'
import { Download, MoreHorizontal } from 'lucide-react'
import { useState } from 'react'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import { fileResourceKind, withExtensionFallback } from '@/utils/file-resource-url'
import { AttachmentPreviewToolbar } from './attachment-preview-toolbar'
import { canDownloadPreviewUrl, downloadPreviewFile } from './download-preview-file'

interface ImagePreviewContentProps {
  url: string
  attachmentSrc?: string
  filename?: string
  alt?: string
  onClose: () => void
}

function ImagePreviewActions({
  attachmentSrc,
  filename,
}: {
  attachmentSrc?: string
  filename?: string
}) {
  if (!attachmentSrc || !canDownloadPreviewUrl(attachmentSrc)) return null

  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          className="flex size-9 items-center justify-center rounded-full bg-white/10 transition-all hover:bg-white/20 active:scale-95"
          aria-label="更多操作"
        >
          <MoreHorizontal size={18} className="text-white" />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Content
        align="end"
        sideOffset={8}
        className="z-[60] w-44 rounded-lg bg-white p-1.5 shadow-lg ring-1 ring-black/5"
      >
        <PopoverPrimitive.Close asChild>
          <button
            type="button"
            onClick={() => void downloadPreviewFile(attachmentSrc, filename)}
            className="flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-sm text-slate-700 transition-all hover:bg-slate-50 active:scale-[0.98]"
          >
            <Download size={16} className="shrink-0 text-slate-400" />
            <span>下载图片</span>
          </button>
        </PopoverPrimitive.Close>
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Root>
  )
}

export function ImagePreviewContent({
  url,
  attachmentSrc,
  filename,
  alt,
  onClose,
}: ImagePreviewContentProps) {
  const effectiveFilename =
    filename ||
    (attachmentSrc ? withExtensionFallback(alt ?? '', attachmentSrc) : alt?.trim()) ||
    undefined
  const title = effectiveFilename || '图片预览'
  const [unavailable, setUnavailable] = useState(false)

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-black/95">
      <AttachmentPreviewToolbar
        title={title}
        onClose={onClose}
        tone="dark"
        actions={<ImagePreviewActions attachmentSrc={attachmentSrc} filename={effectiveFilename} />}
      />
      <div className="relative flex min-h-0 flex-1 items-center justify-center">
        {unavailable ? (
          <p className="text-sm text-white/70">工作区文件当前不可用</p>
        ) : (
          <TransformWrapper
            key={url}
            initialScale={1}
            minScale={0.5}
            maxScale={4}
            doubleClick={{ mode: 'toggle' }}
            pinch={{ step: 5 }}
            wheel={{ step: 0.1 }}
          >
            {({ resetTransform }) => (
              <div
                className="flex h-full w-full items-center justify-center"
                onClick={(event) => {
                  if (event.target === event.currentTarget) {
                    resetTransform()
                    onClose()
                  }
                }}
              >
                <TransformComponent
                  wrapperStyle={{ width: '100%', height: '100%' }}
                  contentStyle={{
                    width: '100%',
                    height: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <img
                    src={url}
                    alt={alt ?? '预览'}
                    className="max-h-full max-w-full select-none object-contain"
                    draggable={false}
                    onError={
                      fileResourceKind(attachmentSrc) === 'workfile'
                        ? () => setUnavailable(true)
                        : undefined
                    }
                  />
                </TransformComponent>
              </div>
            )}
          </TransformWrapper>
        )}
      </div>
    </div>
  )
}
