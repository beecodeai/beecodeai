import * as PopoverPrimitive from '@radix-ui/react-popover'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileWarning,
  MoreHorizontal,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import { toast } from 'sonner'
import { ImageAnnotateIcon } from '@/components/tasks/image-annotate-icon'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import {
  fileResourceKind,
  getFileResourceUrl,
  isFileResourceUrl,
  withExtensionFallback,
} from '@/utils/file-resource-url'
import { IMAGE_SCALE_FLOOR, imageMaxScale } from '@/utils/image-zoom'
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
  /** 任务页传入时，App 托管图片的菜单出现「图片标注」 */
  onAnnotateImage?: (item: { src: string; name: string }) => void
}

function ImagePreviewActions({
  url,
  attachmentSrc,
  filename,
  onAnnotate,
}: {
  url: string
  attachmentSrc?: string
  filename?: string
  onAnnotate?: () => void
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
        {onAnnotate && (
          <MenuButton onClick={onAnnotate}>
            <span className="shrink-0 text-slate-400">
              <ImageAnnotateIcon size={16} />
            </span>
            <span>图片标注</span>
          </MenuButton>
        )}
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
              buildFileReferenceMarkdown(filename || '图片', referenceSrc, {
                image: true,
              }),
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

/** 「取不到」时的标题：workfile 与附件分开说，跟各自的可用性语义对齐。 */
function unavailableTitle(ref: string | undefined): string {
  return fileResourceKind(ref) === 'workfile' ? '工作区文件当前不可用' : '附件读取失败'
}

/**
 * 解码失败时浏览器不给原因，能说清的只有格式名：优先文件名扩展名（HEIC/TIFF/PSD），
 * 文件名没有扩展名时退回服务端 mediaType，两者都没有就不写格式。
 */
function imageFormatLabel(
  filename: string | undefined,
  mediaType: string | undefined,
): string | undefined {
  const trimmed = filename?.trim() ?? ''
  const dot = trimmed.lastIndexOf('.')
  if (dot > 0 && dot < trimmed.length - 1) return trimmed.slice(dot + 1).toUpperCase()
  const subtype = mediaType?.split(';')[0]?.split('/')[1]?.trim()
  return subtype ? subtype.toUpperCase() : undefined
}

function decodeFailureMessage(format: string | undefined): string {
  if (!format) return '当前客户端不支持此图片格式，可下载后用其他应用打开。'
  return `当前客户端不支持 ${format} 格式，可下载后用其他应用打开。`
}

/**
 * 失败只分两种成因：
 * - unavailable：文件取不到（解析 access URL 失败，或元数据探测失败），展示服务端原因 + 错误码；
 * - undecodable：文件在、当前客户端解不了，展示格式提示；
 * - probing：img onError 后正在查元数据区分上面两者。
 */
type ImageFailure =
  | { status: 'probing' }
  | { status: 'unavailable'; text: string }
  | { status: 'undecodable'; text: string }

export function ImagePreviewContent({
  url,
  attachmentSrc,
  filename,
  alt,
  fileAccessPaths,
  onClose,
  navigation,
  nested,
  onAnnotateImage,
}: ImagePreviewContentProps) {
  const effectiveFilename =
    filename ||
    (attachmentSrc ? withExtensionFallback(alt ?? '', attachmentSrc) : alt?.trim()) ||
    undefined
  const title = effectiveFilename || '图片预览'
  // 能否用文件元数据判定成因，只看这张图是不是文件引用（url 或 attachmentSrc 任一）。
  const fileRef = isFileResourceUrl(attachmentSrc)
    ? attachmentSrc
    : isFileResourceUrl(url)
      ? url
      : undefined
  const [failure, setFailure] = useState<ImageFailure | null>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  // 最大缩放按原图分辨率算：整页大图能放到原图 1:1，小图仍保留 4 倍。
  const [maxScale, setMaxScale] = useState(IMAGE_SCALE_FLOOR)
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(() =>
    isFileResourceUrl(url) ? null : url,
  )
  // 图片真正 load 成功后才允许进标注：HEIC/TIFF 在 onError 之前菜单就已经能点，
  // 只按 resolvedUrl 判断会把用户送进白屏标注页。
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)
  // 解析与探测结果只在这张图仍然有效时落地，切图后丢弃过期结果。
  const requestSeq = useRef(0)
  // 同一次预览只重签一次；第二次加载失败才回服务端查元数据。
  const retried = useRef(false)
  const canPrevious = Boolean(navigation && navigation.index > 0)
  const canNext = Boolean(navigation && navigation.index < navigation.count - 1)
  const imageLoaded = resolvedUrl !== null && loadedUrl === resolvedUrl
  const annotate =
    onAnnotateImage && fileRef && resolvedUrl && imageLoaded && !failure
      ? () =>
          onAnnotateImage({
            src: resolvedUrl,
            name: effectiveFilename || '图片标注',
          })
      : undefined

  useEffect(() => {
    requestSeq.current += 1
    retried.current = false
    setFailure(null)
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
      (cause) => {
        if (active) setFailure({ status: 'unavailable', text: errorText(cause) })
      },
    )
    return () => {
      active = false
    }
  }, [effectiveFilename, fileAccessPaths, url])

  // 图片加载完成、预览区尺寸变化（转屏等）时重算最大缩放；图片还没量出尺寸时保持 4 倍。
  useEffect(() => {
    // resolvedUrl 决定 img 是否挂载，所以它变化时要重新挂观察器。
    const image = resolvedUrl ? imageRef.current : null
    if (!image) return
    const update = () => setMaxScale(imageMaxScale(image.naturalWidth, image.clientWidth))
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(image)
    return () => observer.disconnect()
  }, [resolvedUrl])

  const probeMetadata = useCallback(
    (seq: number, ref: string) => {
      setFailure({ status: 'probing' })
      const client = getClient()
      if (!client) {
        setFailure({
          status: 'unavailable',
          text: '无法连接服务器，请稍后重试',
        })
        return
      }
      // 浏览器不把解码失败原因交给 JS，回服务端查一次元数据：查得到=格式问题，查不到=文件取不到。
      void client.file.getMetadata(ref).then(
        (metadata) => {
          if (requestSeq.current !== seq) return
          setFailure({
            status: 'undecodable',
            text: decodeFailureMessage(imageFormatLabel(effectiveFilename, metadata.mediaType)),
          })
        },
        (cause) => {
          if (requestSeq.current !== seq) return
          setFailure({ status: 'unavailable', text: errorText(cause) })
        },
      )
    },
    [effectiveFilename],
  )

  const handleLoadError = useCallback(() => {
    if (!fileRef) return
    const seq = ++requestSeq.current
    // 投影里的签名链接可能已过期：先用原 ref 重新签发并重试，重试仍失败才怀疑格式。
    if (retried.current) {
      probeMetadata(seq, fileRef)
      return
    }
    retried.current = true
    // 先卸载当前 img：重签若落在同一秒、URL 与当前相同，React 不会重新挂载，浏览器也就不会重新请求。
    setResolvedUrl(null)
    void getFileResourceUrl(fileRef, { filename: effectiveFilename }).then(
      (nextUrl) => {
        if (requestSeq.current !== seq) return
        setFailure(null)
        setResolvedUrl(nextUrl)
      },
      (cause) => {
        if (requestSeq.current !== seq) return
        setFailure({ status: 'unavailable', text: errorText(cause) })
      },
    )
  }, [effectiveFilename, fileRef, probeMetadata])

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
            onAnnotate={annotate}
          />
        }
      />
      <div data-capture-region className="relative flex min-h-0 flex-1 items-center justify-center">
        {failure ? (
          failure.status === 'probing' ? (
            <p className="text-sm text-slate-500">正在确认原因…</p>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <FileWarning className="size-8 text-destructive" aria-hidden="true" />
              <p className="font-medium">
                {failure.status === 'undecodable' ? '无法预览此图片' : unavailableTitle(fileRef)}
              </p>
              <p className="break-all text-sm text-muted-foreground">{failure.text}</p>
            </div>
          )
        ) : !resolvedUrl ? (
          <p className="text-sm text-slate-500">文件加载中…</p>
        ) : (
          <TransformWrapper
            key={resolvedUrl}
            initialScale={1}
            minScale={0.5}
            // 上限跟原图分辨率走（见 utils/image-zoom.ts），不再写死 4 倍。
            maxScale={maxScale}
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
                    ref={imageRef}
                    src={resolvedUrl}
                    alt={alt ?? '预览'}
                    className="max-h-full max-w-full select-none object-contain"
                    draggable={false}
                    onLoad={(event) => {
                      if (resolvedUrl) setLoadedUrl(resolvedUrl)
                      setMaxScale(
                        imageMaxScale(
                          event.currentTarget.naturalWidth,
                          event.currentTarget.clientWidth,
                        ),
                      )
                    }}
                    onError={fileRef ? handleLoadError : undefined}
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
