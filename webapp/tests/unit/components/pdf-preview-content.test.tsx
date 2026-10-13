import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import PdfPreviewContent from '@/components/attachment-preview/pdf-preview-content'

type Listener = (event: { pageNumber?: number; scale?: number; message?: string }) => void

function createViewerApp() {
  const listeners = new Map<string, Set<Listener>>()
  const emit = (name: string, event: unknown) => {
    for (const listener of listeners.get(name) ?? []) listener(event as never)
  }
  const on = vi.fn((name: string, listener: Listener) => {
    const set = listeners.get(name) ?? new Set<Listener>()
    set.add(listener)
    listeners.set(name, set)
  })
  const off = vi.fn((name: string, listener: Listener) => {
    listeners.get(name)?.delete(listener)
  })
  const app = {
    initializedPromise: Promise.resolve(),
    pagesCount: 3,
    eventBus: { on, off, emit },
    pdfViewer: {
      currentScale: 1,
      currentScaleValue: '',
      pagesCount: 3,
      minScale: 0.5,
      maxScale: 4,
    },
    open: vi.fn(async () => {
      emit('pagesinit', {})
      emit('pagechanging', { pageNumber: 2 })
      emit('scalechanging', { scale: 1.2 })
      // 模拟 open() resolve 时页数尚未就绪（小文档）：页码不能被 0 覆盖
      app.pdfViewer.pagesCount = 0
    }),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
  }
  return app
}

async function renderWithViewer() {
  const view = render(
    <PdfPreviewContent pdfUrl="http://srv/api/attachment/tok" title="report.pdf" />,
  )
  const iframe = screen.getByTitle('report.pdf') as HTMLIFrameElement
  const app = createViewerApp()
  Object.defineProperty(iframe.contentWindow as Window, 'PDFViewerApplication', {
    value: app,
    configurable: true,
  })
  fireEvent.load(iframe)
  await waitFor(() =>
    expect(app.open).toHaveBeenCalledWith({ url: 'http://srv/api/attachment/tok' }),
  )
  return { view, iframe, app }
}

describe('pdf-preview-content 官方 viewer 桥接', () => {
  it('iframe 用空 file 参数加载官方 viewer，PDF 经 open({url}) 跨域取数', async () => {
    const { iframe, app } = await renderWithViewer()
    const src = iframe.getAttribute('src') ?? ''
    expect(src).toContain('pdfjs-viewer/web/viewer.html?file=')
    // PDF 地址不进 URL query（避免官方 viewer 的 validateFileURL 跨域拒绝）
    expect(src).not.toContain('attachment/tok')
    expect(app.open).toHaveBeenCalledWith({ url: 'http://srv/api/attachment/tok' })
  })

  it('页码来自官方 pagechanging，缩放按钮调官方 zoomIn/zoomOut', async () => {
    const { app } = await renderWithViewer()
    await waitFor(() => expect(screen.getByText('2 / 3')).toBeTruthy())
    fireEvent.click(screen.getByLabelText('放大'))
    fireEvent.click(screen.getByLabelText('缩小'))
    expect(app.zoomIn).toHaveBeenCalledTimes(1)
    expect(app.zoomOut).toHaveBeenCalledTimes(1)
  })

  it('卸载时移除全部 eventBus 监听', async () => {
    const { view, app } = await renderWithViewer()
    view.unmount()
    for (const name of ['pagesinit', 'pagechanging', 'scalechanging', 'documenterror']) {
      expect(app.eventBus.off).toHaveBeenCalledWith(name, expect.any(Function))
    }
  })

  it('open() 失败时错误态经 errorText 用中文兜底', async () => {
    render(<PdfPreviewContent pdfUrl="http://srv/api/attachment/broken" title="broken.pdf" />)
    const iframe = screen.getByTitle('broken.pdf') as HTMLIFrameElement
    const app = createViewerApp()
    app.open = vi.fn(async () => {
      throw new Error('Invalid PDF structure')
    })
    Object.defineProperty(iframe.contentWindow as Window, 'PDFViewerApplication', {
      value: app,
      configurable: true,
    })
    fireEvent.load(iframe)
    await waitFor(() => expect(screen.getByText('PDF 加载失败，请稍后重试')).toBeTruthy())
  })

  it('documenterror 事件也经 errorText 用中文兜底', async () => {
    const { app } = await renderWithViewer()
    await act(async () => {
      app.eventBus.emit('documenterror', {
        message: 'PDF.js v4.10.38 Message: Invalid PDF structure Stack: ...',
      })
    })
    expect(screen.getByText('PDF 加载失败，请稍后重试')).toBeTruthy()
  })
})
