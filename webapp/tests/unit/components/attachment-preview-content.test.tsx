/**
 * attachment-viewer.test.tsx — shared attachment preview / MarkdownContent tests
 *
 * 验证统一 MarkdownContent 渲染的嵌套附件链接包含 ?name= 参数。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'
import { MarkdownContent } from '@/components/markdown/markdown-content'
import { enqueueDownload } from '@/plugins/file-download'
import { openAttachment, openLinkInBrowser } from '@/utils/open-link'

// Mock getServerUrl
vi.mock('@/services/server-url', () => ({
  getServerUrl: () => 'http://localhost:9628',
}))

// Mock open-link
vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))

vi.mock('@/utils/open-link', () => ({
  openAttachment: vi.fn(),
  openLinkInBrowser: vi.fn(),
}))

// Mock shiki
vi.mock('@/lib/shiki', () => ({
  getHighlighter: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
  resolveLang: (lang: string) => lang,
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenAttachment = openAttachment as unknown as ReturnType<typeof vi.fn>
const mockOpenLinkInBrowser = openLinkInBrowser as unknown as ReturnType<typeof vi.fn>
const { mockCopy, mockRenderMermaid } = vi.hoisted(() => ({
  mockCopy: vi.fn(),
  mockRenderMermaid: vi.fn(),
}))

vi.mock('@/lib/mermaid', () => ({
  renderMermaid: (...args: unknown[]) => mockRenderMermaid(...args),
}))

vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mockCopy, copied: false }),
}))

describe('MarkdownContent', () => {
  it('嵌套文件链接 href 包含 ?name= 参数', () => {
    const content = '[报告.pdf](attachment://20260715/uuid.pdf)'
    render(<MarkdownContent content={content} />)
    const link = screen.getByText('报告.pdf')
    const href = link.getAttribute('href')
    expect(href).toContain('/uploads/20260715/uuid.pdf')
    expect(href).toContain('?name=')
    expect(href).toContain('%E6%8A%A5%E5%91%8A')
  })

  it('嵌套图片 src 包含 ?name= 参数', () => {
    const content = '![图片.png](attachment://20260715/uuid.png)'
    render(<MarkdownContent content={content} />)
    const img = screen.getByAltText('图片.png')
    const src = img.getAttribute('src')
    expect(src).toContain('/uploads/20260715/uuid.png')
    expect(src).toContain('?name=')
    expect(src).toContain('%E5%9B%BE%E7%89%87.png')
  })

  it('普通 HTTP 链接不加 ?name=', () => {
    const content = '[外部链接](https://example.com/page)'
    render(<MarkdownContent content={content} />)
    const link = screen.getByText('外部链接')
    const href = link.getAttribute('href')
    expect(href).toBe('https://example.com/page')
    expect(href).not.toContain('?name=')
  })

  it('链接文本无扩展名时自动追加存储文件的扩展名', () => {
    const content = '[点击下载](attachment://20260715/uuid.pdf)'
    render(<MarkdownContent content={content} />)
    const link = screen.getByText('点击下载')
    const href = link.getAttribute('href')
    expect(href).toContain('?name=')
    // 编码的 "点击下载.pdf"
    expect(href).toContain('.pdf')
  })

  it('链接文本扩展名与存储文件不同时仍以存储扩展名为准', () => {
    // 链接文字说 .txt，但实际文件是 .md
    const content = '[笔记.txt](attachment://20260715/uuid.md)'
    render(<MarkdownContent content={content} />)
    const link = screen.getByText('笔记.txt')
    const href = link.getAttribute('href')
    // ?name= 用链接文本（含 .txt）
    expect(href).toContain('?name=')
    expect(href).toContain('.txt')
  })

  it('文本附件预览保留原始 attachment 引用', () => {
    const onPreviewRequest = vi.fn()
    render(
      <MarkdownContent
        content="[笔记.txt](attachment://20260715/uuid.txt)"
        onPreviewRequest={onPreviewRequest}
      />,
    )

    fireEvent.click(screen.getByText('笔记.txt'))
    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'text',
      url: 'http://localhost:9628/uploads/20260715/uuid.txt?name=%E7%AC%94%E8%AE%B0.txt',
      filename: '笔记.txt',
      typeFilename: 'uuid.txt',
      attachmentSrc: 'attachment://20260715/uuid.txt',
    })
  })
})

describe('TextAttachmentPreviewContent menu buttons', () => {
  const testUrl = 'http://localhost:9628/uploads/20260715/uuid.txt?name=test.txt'
  const testAttachmentSrc = 'attachment://20260715/uuid.txt'

  beforeEach(() => {
    mockEnqueueDownload.mockReset()
    mockEnqueueDownload.mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockOpenAttachment.mockClear()
    mockOpenLinkInBrowser.mockClear()
    mockCopy.mockClear()
    mockRenderMermaid.mockReset()
    mockRenderMermaid.mockResolvedValue('<svg data-testid="mermaid-diagram"></svg>')
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Length': '5' }),
      text: () => Promise.resolve('hello'),
    })
  })

  async function renderAndLoad({
    url = testUrl,
    filename = 'test.txt',
    attachmentSrc = testAttachmentSrc,
  } = {}) {
    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          url,
          filename,
          typeFilename: filename,
          attachmentSrc,
        }}
        onClose={vi.fn()}
        onFallback={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(screen.queryByText('加载中...')).not.toBeInTheDocument()
    })
    // 打开 Popover
    fireEvent.click(screen.getByLabelText('更多操作'))
    await waitFor(() => {
      expect(screen.getByText('用浏览器打开')).toBeInTheDocument()
    })
  }

  it('用浏览器打开 → openLinkInBrowser(url)', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('用浏览器打开'))
    expect(mockOpenLinkInBrowser).toHaveBeenCalledWith(testUrl)
  })

  it('下载文件 → enqueueDownload(url + download=1, filename)', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('下载文件'))
    expect(mockEnqueueDownload).toHaveBeenCalledWith({
      url: `${testUrl}&download=1`,
      filename: 'test.txt',
    })
  })

  it('复制链接 → 剪贴板写入完整 HTTP URL', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('复制链接'))
    expect(mockCopy).toHaveBeenCalledWith(testUrl)
  })

  it('复制引用 → 剪贴板写入 attachment Markdown 链接', async () => {
    await renderAndLoad({ filename: 'release [candidate].txt' })
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith(
      '[release \\[candidate\\].txt](attachment://20260715/uuid.txt)',
    )
  })

  it('Markdown 附件渲染 Mermaid SVG', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () => Promise.resolve('```mermaid\ngraph TD\nA-->B\n```'),
    })

    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          url: 'http://localhost:9628/uploads/diagram.md',
          filename: 'diagram.md',
          typeFilename: 'diagram.md',
          attachmentSrc: 'attachment://20260715/diagram.md',
        }}
        onClose={vi.fn()}
        onFallback={vi.fn()}
      />,
    )

    expect(await screen.findByTestId('mermaid-diagram')).toBeInTheDocument()
    expect(mockRenderMermaid).toHaveBeenCalledOnce()
    expect(document.querySelector('.markdown-body')).toHaveClass('markdown-body-document')
  })
})
