/**
 * PDF 附件内嵌预览内容（官方 PDF.js viewer 版）。
 *
 * 不再自研 canvas 渲染与手势：同源 iframe 加载官方 PDF.js legacy viewer App
 * （public/pdfjs-viewer，由 scripts/assemble-pdfjs-viewer.mjs 组装），PDF 取数走官方
 * `PDFViewerApplication.open({ url })`，双指缩放/滚动/渲染全部由官方 PinchToZoom 实现。
 *
 * 为什么用 iframe 直连官方 viewer：
 * - npm 的 pdfjs-dist 不发布 viewer 应用；官方自带手势只在 release 的 legacy viewer 里。
 * - legacy 构建兼容 Android 10 / WebView 114（modern 需要 Chrome 119+ 的 Promise.withResolvers）。
 *
 * file 参数：iframe src 用 `viewer.html?file=`（空值）。空串让 viewer 不回退到内置 demo
 * （defaultUrl），也不会触发 validateFileURL；我们的 PDF 只经同源桥 `open({url})` 加载，
 * 绕过 validateFileURL 的跨域限制（APK 里 viewer 在 http://localhost、附件在 Server origin）。
 */
import { FileWarning, Minus, Plus } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

/** 官方 viewer 暴露在 iframe window 上的全局对象（无 TS 类型，仅声明我们用到的部分）。 */
interface ViewerEvent {
  pageNumber: number
  scale: number
  message?: string
}
interface ViewerEventBus {
  on(name: string, listener: (event: ViewerEvent) => void): void
  off(name: string, listener: (event: ViewerEvent) => void): void
}
interface PdfViewerApplication {
  initializedPromise: Promise<void>
  pagesCount: number
  eventBus: ViewerEventBus
  pdfViewer: {
    currentScale: number
    currentScaleValue: string
    pagesCount: number
    minScale: number
    maxScale: number
  }
  open(args: { url: string }): Promise<void>
  zoomIn(): void
  zoomOut(): void
}
type ViewerWindow = Window & { PDFViewerApplication?: PdfViewerApplication }

const VIEWER_PATH = 'pdfjs-viewer/web/viewer.html?file='
const DEFAULT_MIN_SCALE = 0.5
const DEFAULT_MAX_SCALE = 4

interface PdfPreviewContentProps {
  pdfUrl: string
  title: string
}

function pdfErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'name' in error && error.name === 'PasswordException') {
    return '该 PDF 需要密码，无法在应用内预览'
  }
  if (error instanceof Error && error.message) return `PDF 加载失败：${error.message}`
  return 'PDF 加载失败，请稍后重试'
}

export default function PdfPreviewContent({ pdfUrl, title }: PdfPreviewContentProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const appRef = useRef<PdfViewerApplication | null>(null)
  const openedUrlRef = useRef<string | null>(null)
  const aliveRef = useRef(true)
  const [viewerReady, setViewerReady] = useState(false)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [message, setMessage] = useState('')
  const [currentPage, setCurrentPage] = useState(1)
  const [numPages, setNumPages] = useState(0)
  const [scale, setScale] = useState(1)
  const [minScale, setMinScale] = useState(DEFAULT_MIN_SCALE)
  const [maxScale, setMaxScale] = useState(DEFAULT_MAX_SCALE)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const onViewerLoad = useCallback(() => {
    const app = (iframeRef.current?.contentWindow as ViewerWindow | null)?.PDFViewerApplication
    if (!app) {
      setMessage('无法初始化 PDF 查看器')
      setStatus('error')
      return
    }
    appRef.current = app
    void app.initializedPromise.then(() => {
      if (appRef.current === app) setViewerReady(true)
    })
  }, [])

  // 打开/切换 PDF：只在 URL 变化时调 open（StrictMode 二次 setup 不会重复 open）；
  // 监听器每次 setup 都重新挂（cleanup 会移除）。结果按 aliveRef + openedUrlRef 判定。
  useEffect(() => {
    const app = appRef.current
    if (!viewerReady || !app) return
    const onPagesInit = () => {
      app.pdfViewer.currentScaleValue = 'page-width'
      // 页数在 pagesinit 时就绪；open() resolve 时可能仍为 0（小文档），不能只用后者。
      setNumPages(app.pdfViewer.pagesCount)
    }
    const onPageChanging = (event: ViewerEvent) => setCurrentPage(event.pageNumber)
    const onScaleChanging = (event: ViewerEvent) => {
      setScale(event.scale)
      if (Number.isFinite(app.pdfViewer.minScale)) setMinScale(app.pdfViewer.minScale)
      if (Number.isFinite(app.pdfViewer.maxScale)) setMaxScale(app.pdfViewer.maxScale)
    }
    const onDocumentError = (event: ViewerEvent) => {
      setMessage(event.message ? `PDF 加载失败：${event.message}` : 'PDF 加载失败，请稍后重试')
      setStatus('error')
    }
    app.eventBus.on('pagesinit', onPagesInit)
    app.eventBus.on('pagechanging', onPageChanging)
    app.eventBus.on('scalechanging', onScaleChanging)
    app.eventBus.on('documenterror', onDocumentError)

    if (openedUrlRef.current !== pdfUrl) {
      openedUrlRef.current = pdfUrl
      setStatus('loading')
      app
        .open({ url: pdfUrl })
        .then(() => {
          if (!aliveRef.current || appRef.current !== app || openedUrlRef.current !== pdfUrl) return
          app.pdfViewer.currentScaleValue = 'page-width'
          if (app.pdfViewer.pagesCount > 0) setNumPages(app.pdfViewer.pagesCount)
          setScale(app.pdfViewer.currentScale)
          if (Number.isFinite(app.pdfViewer.minScale)) setMinScale(app.pdfViewer.minScale)
          if (Number.isFinite(app.pdfViewer.maxScale)) setMaxScale(app.pdfViewer.maxScale)
          setStatus('ready')
        })
        .catch((error: unknown) => {
          if (!aliveRef.current || appRef.current !== app || openedUrlRef.current !== pdfUrl) return
          setMessage(pdfErrorMessage(error))
          setStatus('error')
        })
    }

    return () => {
      app.eventBus.off('pagesinit', onPagesInit)
      app.eventBus.off('pagechanging', onPageChanging)
      app.eventBus.off('scalechanging', onScaleChanging)
      app.eventBus.off('documenterror', onDocumentError)
    }
  }, [viewerReady, pdfUrl])

  if (status === 'error') {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <FileWarning className="size-8 text-destructive" aria-hidden="true" />
        <p className="text-sm break-all text-muted-foreground">{message}</p>
      </div>
    )
  }

  return (
    <div className="relative flex min-h-0 flex-1 bg-background">
      <iframe
        ref={iframeRef}
        src={`${import.meta.env.BASE_URL}${VIEWER_PATH}`}
        onLoad={onViewerLoad}
        title={title}
        className="min-h-0 w-full flex-1 border-0 bg-white"
      />
      {status === 'ready' && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between p-3">
          <span className="pointer-events-auto rounded-full bg-black/60 px-2.5 py-1 text-xs text-white">
            {currentPage} / {numPages || '…'}
          </span>
          <div className="pointer-events-auto flex flex-col gap-2">
            <button
              type="button"
              onClick={() => appRef.current?.zoomIn()}
              disabled={scale >= maxScale}
              aria-label="放大"
              className="flex size-9 items-center justify-center rounded-full bg-white/95 text-slate-700 shadow-md transition-transform active:scale-95 disabled:opacity-40"
            >
              <Plus size={18} />
            </button>
            <button
              type="button"
              onClick={() => appRef.current?.zoomOut()}
              disabled={scale <= minScale}
              aria-label="缩小"
              className="flex size-9 items-center justify-center rounded-full bg-white/95 text-slate-700 shadow-md transition-transform active:scale-95 disabled:opacity-40"
            >
              <Minus size={18} />
            </button>
          </div>
        </div>
      )}
      {status === 'loading' && (
        <div className="absolute inset-0 flex items-center justify-center bg-background text-sm text-muted-foreground">
          加载中...
        </div>
      )}
    </div>
  )
}
