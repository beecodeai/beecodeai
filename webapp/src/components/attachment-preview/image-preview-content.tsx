import * as PopoverPrimitive from '@radix-ui/react-popover'
import { Check, ChevronLeft, ChevronRight, Copy, Download, MoreHorizontal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import { toast } from 'sonner'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import {
  fileResourceKind,
  getFileResourceUrl,
  isFileResourceUrl,
  withExtensionFallback,
} from '@/utils/file-resource-url'
import { AttachmentPreviewToolbar } from './attachment-preview-toolbar'
import { canDownloadPreviewUrl, downloadPreviewFile } from './download-preview-file'
import { MenuButton } from './preview-menu-button'
import { buildFileReferenceMarkdown } from './reference-markdown'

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
  nested?: boolean
}

function ImagePreviewActions({
  url,
  attachmentSrc,
  filename,
}: {
  url: string
  attachmentSrc?: string
  filename?: string
}) {
  const { copy: copyLink, copied: copiedLink } = useClipboard()
  const { copy: copyReference, copied: copiedReference } = useClipboard()
  // canonical 文件引用优先；否则用可复制的图片地址本身。
  const fileResourceSrc =
    attachmentSrc && canDownloadPreviewUrl(attachmentSrc) ? attachmentSrc : undefined
  const referenceSrc = fileResourceSrc ?? url
  // data: 内嵌图没有可复制的地址，不提供菜单。
  if (!fileResourceSrc && !/^(https?|mention):/i.test(url)) return null

  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          className="flex size-9 items-center justify-center rounded-full bg-slate-100 transition-all hover:bg-slate-200 active:scale-95"
          aria-label="更多操作"
        >
          <MoreHorizontal size={18} className="text-slate-700" />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Content
        align="end"
        sideOffset={8}
        className="z-[60] w-44 rounded-lg bg-white p-1.5 shadow-lg ring-1 ring-black/5"
      >
        {fileResourceSrc && (
          <MenuButton onClick={() => void downloadPreviewFile(fileResourceSrc, filename)}>
            <Download size={16} className="shrink-0 text-slate-400" />
            <span>下载图片</span>
          </MenuButton>
        )}
        <MenuButton
          closeOnClick={false}
          onClick={() => {
            if (!fileResourceSrc) {
              void copyLink(url)
              return
            }
            void getFileResourceUrl(fileResourceSrc, { filename })
              .then((resolved) => copyLink(resolved))
              .catch((cause) => toast.error(errorText(cause, '文件链接不可用')))
          }}
        >
          {copiedLink ? (
            <Check size={16} />
          ) : (
            <Copy size={16} className="shrink-0 text-slate-400" />
          )}
          <span>{copiedLink ? '已复制' : '复制链接'}</span>
        </MenuButton>
        <MenuButton
          closeOnClick={false}
          onClick={() =>
            void copyReference(
              buildFileReferenceMarkdown(filename || '图片', referenceSrc, { image: true }),
            )
          }
        >
          {copiedReference ? (
            <Check size={16} />
          ) : (
            <Copy size={16} className="shrink-0 text-slate-400" />
          )}
          <span>{copiedReference ? '已复制' : '复制引用'}</span>
        </MenuButton>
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
  nested,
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

  const titleContent = navigation ? (
    <div className="flex min-w-0 items-center justify-center gap-1">
      <button
        type="button"
        onClick={navigation.onPrevious}
        disabled={!canPrevious}
        className="flex size-9 shrink-0 items-center justify-center rounded-full transition-all hover:bg-slate-100 active:scale-95 disabled:pointer-events-none disabled:opacity-25"
        aria-label="上一张图片"
      >
        <ChevronLeft size={20} />
      </button>
      <div className="flex min-w-0 items-baseline justify-center gap-1.5 text-center">
        <span className="min-w-0 truncate text-sm font-medium" title={title}>
          {title}
        </span>
        <span className="shrink-0 text-xs font-normal text-slate-400">
          {navigation.index + 1}/{navigation.count}
        </span>
      </div>
      <button
        type="button"
        onClick={navigation.onNext}
        disabled={!canNext}
        className="flex size-9 shrink-0 items-center justify-center rounded-full transition-all hover:bg-slate-100 active:scale-95 disabled:pointer-events-none disabled:opacity-25"
        aria-label="下一张图片"
      >
        <ChevronRight size={20} />
      </button>
    </div>
  ) : undefined

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-white">
      <AttachmentPreviewToolbar
        title={title}
        titleContent={titleContent}
        onClose={onClose}
        nested={nested}
        tone="white"
        actions={
          <ImagePreviewActions
            url={url}
            attachmentSrc={attachmentSrc}
            filename={effectiveFilename}
          />
        }
      />
      <div className="relative flex min-h-0 flex-1 items-center justify-center">
        {unavailable ? (
          <p className="text-sm text-slate-500">工作区文件当前不可用</p>
        ) : !resolvedUrl ? (
          <p className="text-sm text-slate-500">文件加载中…</p>
        ) : (
          <TransformWrapper
            key={resolvedUrl}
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
