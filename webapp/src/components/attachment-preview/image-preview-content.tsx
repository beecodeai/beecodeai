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
import {
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  type ReactZoomPanPinchRef,
  TransformComponent,
  TransformWrapper,
} from 'react-zoom-pan-pinch'
import { toast } from 'sonner'
import { ImageAnnotateIcon } from '@/components/tasks/image-annotate-icon'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import {
  fileResourceKind,
  getFileResourceUrl,
  isFileResourceUrl,
  withExtensionFallback,
} from '@/utils/file-resource-url'
import {
  clampImageScale,
  IMAGE_ZOOM_BUTTON_STEP,
  imageMaxScale,
  nextDoubleClickScale,
  type WebKitGestureEvent,
  wheelZoomCoef,
  wheelZoomFactor,
  zoomTransformAtPoint,
} from '@/utils/image-zoom'
import { isMacos, isTouchPrimary } from '@/utils/platform'
import { AttachmentPreviewToolbar } from './attachment-preview-toolbar'
import { canDownloadPreviewUrl, downloadPreviewFile } from './download-preview-file'
import { MenuButton } from './preview-menu-button'
import { buildFileReferenceMarkdown } from './reference-markdown'
import { ZoomControls } from './zoom-controls'

/**
 * 预览区的平移边界：内容按左上角为原点平移，放大后最多贴住视口边；没放大时居中。
 * 内容区按图片适配尺寸建，所以边界就是图片边界，不是预览区边界。
 */
function clampPreviewAxis(
  value: number,
  wrapperLength: number,
  contentLength: number,
  scale: number,
): number {
  const scaled = contentLength * scale
  if (scaled <= wrapperLength) return (wrapperLength - scaled) / 2
  return Math.min(0, Math.max(wrapperLength - scaled, value))
}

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
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 })
  const [wrapperSize, setWrapperSize] = useState({ width: 0, height: 0 })
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  // 图片适配后的显示尺寸：内容区按它建，平移边界才是图片边界而不是预览区边界。
  const fit = useMemo(() => {
    if (
      !(naturalSize.width > 0) ||
      !(naturalSize.height > 0) ||
      !(wrapperSize.width > 0) ||
      !(wrapperSize.height > 0)
    ) {
      return { width: 0, height: 0 }
    }
    const ratio = Math.min(
      1,
      wrapperSize.width / naturalSize.width,
      wrapperSize.height / naturalSize.height,
    )
    return {
      width: Math.max(1, naturalSize.width * ratio),
      height: Math.max(1, naturalSize.height * ratio),
    }
  }, [naturalSize, wrapperSize])
  const maxScale = useMemo(
    () => imageMaxScale(naturalSize.width, fit.width),
    [naturalSize.width, fit.width],
  )
  // 原图 1:1 对应的缩放倍数；小图适应窗口时就是 1（100%）。
  const nativeScale = fit.width > 0 ? naturalSize.width / fit.width : 1
  // 桌面端（鼠标 / 触控板）才显示缩放控件和快捷键；触摸设备保持手势。
  const desktopControls = !isTouchPrimary()
  const maxScaleRef = useRef(maxScale)
  const nativeScaleRef = useRef(nativeScale)
  const fitRef = useRef(fit)
  const zoomRef = useRef<ReactZoomPanPinchRef | null>(null)
  const viewRef = useRef({ scale: 1, x: 0, y: 0 })
  const [viewScale, setViewScale] = useState(1)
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
  // 桌面端、图片真正加载出来后才有缩放控件；失败 / 加载中都显示不了百分比。
  const showZoomControls = desktopControls && imageLoaded && !failure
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
    // 换图时同步重置本地视图状态（TransformWrapper 会按 resolvedUrl 重新挂载）。
    viewRef.current = { scale: 1, x: 0, y: 0 }
    setViewScale(1)
    setNaturalSize({ width: 0, height: 0 })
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

  // 预览区尺寸（转屏、窗口缩放）：图片适配尺寸和最大缩放都跟着它走。
  useEffect(() => {
    const wrapper = wrapperRef.current
    if (!wrapper) return
    const update = () =>
      setWrapperSize({ width: wrapper.clientWidth, height: wrapper.clientHeight })
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(wrapper)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    maxScaleRef.current = maxScale
    nativeScaleRef.current = nativeScale
    fitRef.current = fit
  }, [fit, maxScale, nativeScale])

  // 尺寸变化后如果还在适应窗口，重新居中；放大状态保持用户的位置（边界会重新钳制）。
  useEffect(() => {
    if (fit.width <= 0 || fit.height <= 0) return
    if (viewRef.current.scale > 1.001) return
    zoomRef.current?.centerView(1, 0)
  }, [fit])

  const handleTransform = useCallback(
    (
      _ref: ReactZoomPanPinchRef,
      state: { scale: number; positionX: number; positionY: number },
    ) => {
      viewRef.current = { scale: state.scale, x: state.positionX, y: state.positionY }
      setViewScale((previous) =>
        Math.abs(previous - state.scale) < 0.001 ? previous : state.scale,
      )
    },
    [],
  )

  const applyZoom = useCallback(
    (nextScale: number, point: { x: number; y: number }, animationTime = 0) => {
      const wrapper = wrapperRef.current
      const zoom = zoomRef.current
      if (!wrapper || !zoom || !(fitRef.current.width > 0)) return
      const target = clampImageScale(nextScale, maxScaleRef.current)
      const current = viewRef.current
      if (Math.abs(target - current.scale) < 0.0001) return
      const next = zoomTransformAtPoint(current, point, target)
      zoom.setTransform(
        clampPreviewAxis(next.x, wrapper.clientWidth, fitRef.current.width, target),
        clampPreviewAxis(next.y, wrapper.clientHeight, fitRef.current.height, target),
        target,
        animationTime,
      )
    },
    [],
  )

  /** 双指滚动平移：与拖动同一边界，1:1 跟手。 */
  const applyPan = useCallback((nextX: number, nextY: number) => {
    const wrapper = wrapperRef.current
    const zoom = zoomRef.current
    if (!wrapper || !zoom || !(fitRef.current.width > 0)) return
    const scale = viewRef.current.scale
    zoom.setTransform(
      clampPreviewAxis(nextX, wrapper.clientWidth, fitRef.current.width, scale),
      clampPreviewAxis(nextY, wrapper.clientHeight, fitRef.current.height, scale),
      scale,
      0,
    )
  }, [])

  const zoomAboutCenter = useCallback(
    (target: number, animationTime = 120) => {
      const wrapper = wrapperRef.current
      if (!wrapper) return
      applyZoom(target, { x: wrapper.clientWidth / 2, y: wrapper.clientHeight / 2 }, animationTime)
    },
    [applyZoom],
  )

  // 滚轮 / 触控板：macOS 两指滚动 = 平移（预览 / Figma 惯例），其他平台滚轮 = 缩放；
  // 捏合（ctrl+wheel）与 ⌘ / Ctrl + 滚轮 = 缩放。挂在图片区，工具栏上滚不生效。
  useEffect(() => {
    const wrapper = wrapperRef.current
    if (!wrapper) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = wrapper.getBoundingClientRect()
      // 捏合 / ⌘+滚轮是像素级小步长，用捏合系数；鼠标滚轮整格用滚轮系数。
      if (event.ctrlKey || event.metaKey) {
        const factor = wheelZoomFactor(
          event.deltaY,
          event.deltaMode,
          wheelZoomCoef(event.deltaY, event.deltaMode),
        )
        if (factor === 1) return
        applyZoom(viewRef.current.scale * factor, {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        })
        return
      }
      if (isMacos()) {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1
        applyPan(viewRef.current.x - event.deltaX * unit, viewRef.current.y - event.deltaY * unit)
        return
      }
      const factor = wheelZoomFactor(event.deltaY, event.deltaMode)
      if (factor === 1) return
      applyZoom(viewRef.current.scale * factor, {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      })
    }
    wrapper.addEventListener('wheel', onWheel, { passive: false })
    return () => wrapper.removeEventListener('wheel', onWheel)
  }, [applyPan, applyZoom])

  // WebKit 专有捏合事件（Safari / macOS 桌面客户端）：按手指距离 1:1 缩放，
  // 并阻止页面自身缩放——不处理的话 Safari 会把整个页面放大，图片本身不动。
  useEffect(() => {
    // 只在桌面（鼠标 / 触控板）接：iOS 的触摸捏合也会发 gesture 事件，
    // 接上会和库的触摸捏合重复放大。
    if (!desktopControls) return
    const wrapper = wrapperRef.current
    if (!wrapper) return
    let baseScale: number | null = null
    const onGestureStart = (event: WebKitGestureEvent) => {
      event.preventDefault()
      baseScale = viewRef.current.scale
    }
    const onGestureChange = (event: WebKitGestureEvent) => {
      event.preventDefault()
      const rect = wrapper.getBoundingClientRect()
      applyZoom((baseScale ?? viewRef.current.scale) * (event.scale || 1), {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      })
    }
    const onGestureEnd = (event: WebKitGestureEvent) => {
      event.preventDefault()
      baseScale = null
    }
    wrapper.addEventListener('gesturestart', onGestureStart)
    wrapper.addEventListener('gesturechange', onGestureChange)
    wrapper.addEventListener('gestureend', onGestureEnd)
    return () => {
      wrapper.removeEventListener('gesturestart', onGestureStart)
      wrapper.removeEventListener('gesturechange', onGestureChange)
      wrapper.removeEventListener('gestureend', onGestureEnd)
    }
  }, [applyZoom, desktopControls])

  // 桌面快捷键：+ / − 缩放，0 适应窗口，1 实际大小；不拦 Ctrl / ⌘（那是浏览器缩放）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const wrapper = wrapperRef.current
      if (!wrapper || wrapper.closest('[inert]')) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
      ) {
        return
      }
      const scale = viewRef.current.scale
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomAboutCenter(scale * IMAGE_ZOOM_BUTTON_STEP)
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        zoomAboutCenter(scale / IMAGE_ZOOM_BUTTON_STEP)
      } else if (event.key === '0') {
        event.preventDefault()
        zoomAboutCenter(1, 150)
      } else if (event.key === '1') {
        event.preventDefault()
        zoomAboutCenter(nativeScaleRef.current, 150)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [zoomAboutCenter])

  // 双击 / 双击触摸：在适应窗口和 100% 之间切换，以点击位置为中心。
  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const wrapper = wrapperRef.current
      if (!wrapper) return
      const rect = wrapper.getBoundingClientRect()
      const next = nextDoubleClickScale(
        viewRef.current.scale,
        nativeScaleRef.current,
        maxScaleRef.current,
      )
      applyZoom(next, { x: event.clientX - rect.left, y: event.clientY - rect.top }, 150)
    },
    [applyZoom],
  )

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
        trailing={
          showZoomControls ? (
            <ZoomControls
              scale={viewScale}
              maxScale={maxScale}
              nativeScale={nativeScale}
              onZoomIn={() => zoomAboutCenter(viewScale * IMAGE_ZOOM_BUTTON_STEP)}
              onZoomOut={() => zoomAboutCenter(viewScale / IMAGE_ZOOM_BUTTON_STEP)}
              onFit={() => zoomAboutCenter(1, 150)}
              onActualSize={() => zoomAboutCenter(nativeScale, 150)}
            />
          ) : undefined
        }
        balancedSlotClass={showZoomControls ? 'h-9 w-[10.5rem]' : undefined}
        actions={
          <ImagePreviewActions
            url={url}
            attachmentSrc={attachmentSrc}
            filename={effectiveFilename}
            onAnnotate={annotate}
          />
        }
      />
      <div
        ref={wrapperRef}
        data-capture-region
        className={cn(
          // select-none：拖拽平移 / 捏合时不允许选中文字（Safari 需要 -webkit- 前缀，由 Tailwind 一起输出）
          'relative flex min-h-0 flex-1 select-none items-center justify-center',
          viewScale > 1.01 && 'cursor-grab active:cursor-grabbing',
        )}
        onDoubleClick={desktopControls ? handleDoubleClick : undefined}
      >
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
            ref={zoomRef}
            initialScale={1}
            // 移动端保留 0.5 下限（捏合可以缩小看全图）；桌面的滚轮 / 按钮自己钳在适应窗口。
            minScale={0.5}
            // 上限跟原图分辨率走（见 utils/image-zoom.ts），不再写死 4 倍。
            maxScale={maxScale}
            centerOnInit
            centerZoomedOut
            // 桌面走自己的滚轮 / 双击（以光标为中心、按原图 1:1 封顶）；触摸端保留库的双击。
            doubleClick={desktopControls ? { disabled: true } : { mode: 'toggle' }}
            wheel={{ disabled: true }}
            pinch={{ step: 5 }}
            onTransform={handleTransform}
          >
            {() => (
              // 内层 transform 容器是 100%×100%，点空白的 target 永远不是外层，
              // 之前那段「点空白关闭」不可达，已删除（关预览走 ✕ 与 Esc）。
              <div className="flex h-full w-full items-center justify-center">
                <TransformComponent
                  wrapperStyle={{ width: '100%', height: '100%' }}
                  // 图片尺寸量出来后内容区就是适配尺寸：库的平移边界按图片算，放大后拖不到图片外。
                  // 量出来之前先按 100% 内容居中，图片才能加载、拿 naturalWidth。
                  contentStyle={
                    fit.width > 0
                      ? { width: fit.width, height: fit.height }
                      : {
                          width: '100%',
                          height: '100%',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }
                  }
                >
                  <img
                    src={resolvedUrl}
                    alt={alt ?? '预览'}
                    className={cn(
                      'block select-none',
                      fit.width === 0 && 'max-h-full max-w-full object-contain',
                    )}
                    style={fit.width > 0 ? { width: fit.width, height: fit.height } : undefined}
                    draggable={false}
                    onLoad={(event) => {
                      if (resolvedUrl) setLoadedUrl(resolvedUrl)
                      setNaturalSize({
                        width: event.currentTarget.naturalWidth,
                        height: event.currentTarget.naturalHeight,
                      })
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
