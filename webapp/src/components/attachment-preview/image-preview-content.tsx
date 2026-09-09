import * as PopoverPrimitive from '@radix-ui/react-popover'
import { ChevronLeft, ChevronRight, Download, MoreHorizontal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import {
  fileResourceKind,
  getFileResourceUrl,
  isFileResourceUrl,
  withExtensionFallback,
} from '@/utils/file-resource-url'
import { AttachmentPreviewToolbar } from './attachment-preview-toolbar'
import { canDownloadPreviewUrl, downloadPreviewFile } from './download-preview-file'

interface ImagePreviewContentProps {
  url: string
  attachmentSrc?: string
  filename?: string
  alt?: string
  fileAccessPaths?: Record<string, string>
  onClose: () => void
  navigation?: {
    index: number
    count: number
    onPrevious: () => void
    onNext: () => void
  }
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
  fileAccessPaths,
  onClose,
  navigation,
}: ImagePreviewContentProps) {
  const effectiveFilename =
    filename ||
    (attachmentSrc ? withExtensionFallback(alt ?? '', attachmentSrc) : alt?.trim()) ||
    undefined
  const title = effectiveFilename || '图片预览'
  const [unavailable, setUnavailable] = useState(false)
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(() =>
    isFileResourceUrl(url) ? null : url,
  )
  const scaleRef = useRef(1)
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null)
  const canPrevious = Boolean(navigation && navigation.index > 0)
  const canNext = Boolean(navigation && navigation.index < navigation.count - 1)

  useEffect(() => {
    setUnavailable(false)
    if (!isFileResourceUrl(url)) {
      setResolvedUrl(url)
      return
    }
    let active = true
    setResolvedUrl(null)
    void getFileResourceUrl(url, { filename: effectiveFilename }, fileAccessPaths).then(
      (nextUrl) => {
        if (active) setResolvedUrl(nextUrl)
      },
      () => {
        if (active) setUnavailable(true)
      },
    )
    return () => {
      active = false
    }
  }, [effectiveFilename, fileAccessPaths, url])

  useEffect(() => {
    if (!navigation) return
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      ) {
        return
      }
      if (event.key === 'ArrowLeft' && canPrevious) navigation.onPrevious()
      if (event.key === 'ArrowRight' && canNext) navigation.onNext()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [canNext, canPrevious, navigation])

  const titleContent = navigation ? (
    <div className="flex min-w-0 items-center justify-center gap-1">
      <button
        type="button"
        onClick={navigation.onPrevious}
        disabled={!canPrevious}
        className="flex size-9 shrink-0 items-center justify-center rounded-full transition-all hover:bg-white/10 active:scale-95 disabled:pointer-events-none disabled:opacity-25"
        aria-label="上一张图片"
      >
        <ChevronLeft size={20} />
      </button>
      <div className="flex min-w-0 items-baseline justify-center gap-1.5 text-center">
        <span className="min-w-0 truncate text-sm font-medium" title={title}>
          {title}
        </span>
        <span className="shrink-0 text-xs font-normal text-white/50">
          {navigation.index + 1}/{navigation.count}
        </span>
      </div>
      <button
        type="button"
        onClick={navigation.onNext}
        disabled={!canNext}
        className="flex size-9 shrink-0 items-center justify-center rounded-full transition-all hover:bg-white/10 active:scale-95 disabled:pointer-events-none disabled:opacity-25"
        aria-label="下一张图片"
      >
        <ChevronRight size={20} />
      </button>
    </div>
  ) : undefined

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-black/95">
      <AttachmentPreviewToolbar
        title={title}
        titleContent={titleContent}
        onClose={onClose}
        tone="dark"
        actions={<ImagePreviewActions attachmentSrc={attachmentSrc} filename={effectiveFilename} />}
      />
      <div className="relative flex min-h-0 flex-1 items-center justify-center">
        {unavailable ? (
          <p className="text-sm text-white/70">工作区文件当前不可用</p>
        ) : !resolvedUrl ? (
          <p className="text-sm text-white/70">文件加载中…</p>
        ) : (
          <TransformWrapper
            key={resolvedUrl}
            initialScale={1}
            minScale={0.5}
            maxScale={4}
            doubleClick={{ mode: 'toggle' }}
            pinch={{ step: 5 }}
            wheel={{ step: 0.1 }}
            onTransform={(_ref, state) => {
              scaleRef.current = state.scale
            }}
            onPanningStart={(_ref, event) => {
              if (
                navigation &&
                'touches' in event &&
                event.touches.length === 1 &&
                Math.abs(scaleRef.current - 1) < 0.01
              ) {
                swipeStartRef.current = {
                  x: event.touches[0].clientX,
                  y: event.touches[0].clientY,
                }
              } else {
                swipeStartRef.current = null
              }
            }}
            onPanningStop={(_ref, event) => {
              const start = swipeStartRef.current
              swipeStartRef.current = null
              if (!start || !navigation || !('changedTouches' in event)) return
              const touch = event.changedTouches[0]
              if (!touch) return
              const deltaX = touch.clientX - start.x
              const deltaY = touch.clientY - start.y
              if (Math.abs(deltaX) < 50 || Math.abs(deltaX) <= Math.abs(deltaY) * 1.25) return
              if (deltaX > 0 && canPrevious) navigation.onPrevious()
              if (deltaX < 0 && canNext) navigation.onNext()
            }}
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
                    src={resolvedUrl}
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
