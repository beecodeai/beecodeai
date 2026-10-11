/**
 * PDF 附件内嵌预览内容。
 *
 * 用 Mozilla PDF.js 把每页渲染到 canvas，在现有附件预览浮层里连续滚动阅读，
 * 与 HTML / 图片 / Markdown 预览同一套交互（浮层只盖事件区，输入栏保持可见）。
 *
 * 为什么用 legacy 构建：Android 10 / WebView 114 缺少 v5/v6 需要的
 * `Promise.withResolvers` 与 `Iterator`；v4 的 legacy 构建在 worker 内自带 polyfill，
 * 能在老 WebView 上直接渲染（任务 #44015 真机实测），新设备同样可用，一份构建覆盖全平台。
 *
 * 性能：只为进入视口的页渲染；缩放/宽度变化后按可视区域重绘；卸载时销毁文档。
 */
import { FileWarning, Minus, Plus } from 'lucide-react'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import PdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { useEffect, useRef, useState } from 'react'

// 用 workerSrc 让 PDF.js 按文档生命周期自建、自毁 worker：每个 getDocument 一个独立 worker，
// 由 loadingTask.destroy() 收尾。不能改成模块级 GlobalWorkerOptions.workerPort 单例——React
// StrictMode 的 setup→cleanup→setup 会让第二次 fromPort 命中正在异步销毁的 worker 而抛错。
pdfjsLib.GlobalWorkerOptions.workerSrc = PdfWorkerUrl

const CMAP_URL = `${import.meta.env.BASE_URL}pdfjs/cmaps/`
const STANDARD_FONT_URL = `${import.meta.env.BASE_URL}pdfjs/standard_fonts/`
const MAX_DEVICE_PIXEL_RATIO = 2
const ZOOM_MIN = 0.5
const ZOOM_MAX = 3
const ZOOM_STEP = 0.25
/** A4 竖直的宽高比，作为页面尺寸就绪前的占位。 */
const DEFAULT_ASPECT = 1 / Math.SQRT2
/** 视口外预渲染的纵向余量（px），减少滚动时的空白。 */
const RENDER_MARGIN = '600px 0px'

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
  const scrollRef = useRef<HTMLDivElement>(null)
  const pagesRef = useRef<HTMLDivElement>(null)
  const docRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null)
  const pageCacheRef = useRef(new Map<number, pdfjsLib.PDFPageProxy>())
  const renderTasksRef = useRef(new Map<number, pdfjsLib.RenderTask>())
  // 每页已渲染的 key：`缩放@容器宽度`。任一变化都需要重绘。
  const renderedKeyRef = useRef(new Map<number, string>())
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [message, setMessage] = useState('')
  const [progress, setProgress] = useState<number | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [aspect, setAspect] = useState(DEFAULT_ASPECT)
  const [scale, setScale] = useState(1)
  const [currentPage, setCurrentPage] = useState(1)
  const [containerWidth, setContainerWidth] = useState(0)

  // 加载文档；pdfUrl 变化或卸载时销毁文档与进行中的渲染任务。
  useEffect(() => {
    let cancelled = false
    const loadingTask = pdfjsLib.getDocument({
      url: pdfUrl,
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONT_URL,
    })
    loadingTask.onProgress = ({ loaded, total }: pdfjsLib.OnProgressParameters) => {
      if (!cancelled && total > 0) setProgress(Math.round((loaded / total) * 100))
    }
    loadingTask.promise
      .then(async (doc) => {
        if (cancelled) return
        docRef.current = doc
        const firstPage = await doc.getPage(1)
        if (cancelled) return
        pageCacheRef.current.set(1, firstPage)
        const viewport = firstPage.getViewport({ scale: 1 })
        setAspect(viewport.width / viewport.height)
        setNumPages(doc.numPages)
        setProgress(null)
        setStatus('ready')
      })
      .catch((error) => {
        if (cancelled) return
        setMessage(pdfErrorMessage(error))
        setStatus('error')
      })
    return () => {
      cancelled = true
      for (const renderTask of renderTasksRef.current.values()) renderTask.cancel()
      renderTasksRef.current.clear()
      renderedKeyRef.current.clear()
      pageCacheRef.current.clear()
      docRef.current = null
      void loadingTask.destroy().catch(() => undefined)
    }
  }, [pdfUrl])

  // 容器宽度变化（旋转屏幕、切换浮层宽度）时重绘。
  useEffect(() => {
    const pages = pagesRef.current
    if (!pages || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0)
      setContainerWidth((current) => (current === width ? current : width))
    })
    observer.observe(pages)
    return () => observer.disconnect()
  }, [])

  // 只为进入视口（含前后 600px 余量）的页渲染；缩放或宽度变化后按可视区域重绘。
  useEffect(() => {
    if (status !== 'ready') return
    const scroll = scrollRef.current
    const pages = pagesRef.current
    if (!scroll || !pages || numPages === 0) return
    const devicePixelRatio = Math.min(window.devicePixelRatio || 1, MAX_DEVICE_PIXEL_RATIO)

    const renderPage = async (num: number) => {
      const doc = docRef.current
      const width = containerWidth
      if (!doc || !width) return
      if (renderTasksRef.current.has(num)) return
      const renderKey = `${scale}@${width}`
      if (renderedKeyRef.current.get(num) === renderKey) return
      const wrapper = pages.querySelector<HTMLElement>(`[data-page="${num}"]`)
      const canvas = wrapper?.querySelector('canvas')
      if (!wrapper || !canvas) return
      try {
        const page = pageCacheRef.current.get(num) ?? (await doc.getPage(num))
        if (docRef.current !== doc) return
        pageCacheRef.current.set(num, page)
        const baseViewport = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({ scale: (width / baseViewport.width) * scale })
        canvas.width = Math.floor(viewport.width * devicePixelRatio)
        canvas.height = Math.floor(viewport.height * devicePixelRatio)
        wrapper.style.aspectRatio = String(viewport.width / viewport.height)
        const context = canvas.getContext('2d')
        if (!context) return
        const renderTask = page.render({
          canvasContext: context,
          viewport,
          transform:
            devicePixelRatio === 1 ? undefined : [devicePixelRatio, 0, 0, devicePixelRatio, 0, 0],
        })
        renderTasksRef.current.set(num, renderTask)
        await renderTask.promise
        renderedKeyRef.current.set(num, renderKey)
      } catch {
        // 缩放/宽度切换会取消未完成的渲染，属预期；真正的加载错误由文档级 catch 处理。
      } finally {
        renderTasksRef.current.delete(num)
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const num = Number((entry.target as HTMLElement).dataset.page)
          if (Number.isFinite(num)) void renderPage(num)
        }
      },
      { root: scroll, rootMargin: RENDER_MARGIN },
    )
    for (const element of pages.querySelectorAll<HTMLElement>('[data-page]')) {
      observer.observe(element)
    }

    return () => {
      observer.disconnect()
      // 取消本轮的渲染任务，让重绘能拿到画布；已渲染的 key 保留，仅 key 变化的页会重绘。
      for (const renderTask of renderTasksRef.current.values()) renderTask.cancel()
    }
  }, [status, numPages, scale, containerWidth])

  // 右侧页码：取当前滚过顶部的那一页。
  useEffect(() => {
    if (status !== 'ready') return
    const scroll = scrollRef.current
    const pages = pagesRef.current
    if (!scroll || !pages) return
    let frame = 0
    const update = () => {
      frame = 0
      const top = scroll.getBoundingClientRect().top
      let page = 1
      for (const element of pages.querySelectorAll<HTMLElement>('[data-page]')) {
        if (element.getBoundingClientRect().top - top <= 48) page = Number(element.dataset.page)
        else break
      }
      setCurrentPage(page)
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    scroll.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroll.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [status])

  if (status === 'error') {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <FileWarning className="size-8 text-destructive" aria-hidden="true" />
        <p className="text-sm break-all text-muted-foreground">{message}</p>
      </div>
    )
  }

  const zoom = (delta: number) =>
    setScale((current) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, current + delta)))

  return (
    <div className="relative flex min-h-0 flex-1 bg-[#525659]">
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
        <div ref={pagesRef} className="flex w-full flex-col items-center gap-3 p-3">
          {Array.from({ length: numPages }, (_, index) => {
            const num = index + 1
            return (
              <div
                key={num}
                data-page={num}
                className="w-full bg-white shadow-md"
                style={{ aspectRatio: String(aspect) }}
              >
                <canvas className="block h-full w-full" aria-label={`${title} 第 ${num} 页`} />
              </div>
            )
          })}
        </div>
      </div>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between p-3">
        <span className="pointer-events-auto rounded-full bg-black/60 px-2.5 py-1 text-xs text-white">
          {currentPage} / {numPages || '…'}
        </span>
        <div className="pointer-events-auto flex flex-col gap-2">
          <button
            type="button"
            onClick={() => zoom(ZOOM_STEP)}
            disabled={scale >= ZOOM_MAX}
            aria-label="放大"
            className="flex size-9 items-center justify-center rounded-full bg-white/95 text-slate-700 shadow-md transition-transform active:scale-95 disabled:opacity-40"
          >
            <Plus size={18} />
          </button>
          <button
            type="button"
            onClick={() => zoom(-ZOOM_STEP)}
            disabled={scale <= ZOOM_MIN}
            aria-label="缩小"
            className="flex size-9 items-center justify-center rounded-full bg-white/95 text-slate-700 shadow-md transition-transform active:scale-95 disabled:opacity-40"
          >
            <Minus size={18} />
          </button>
        </div>
      </div>
      {status === 'loading' && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#525659] text-sm text-white/80">
          {progress === null ? '加载中...' : `加载中 ${progress}%`}
        </div>
      )}
    </div>
  )
}
