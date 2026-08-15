import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'
import { MarkdownContent } from '@/components/markdown/markdown-content'
import { enqueueDownload } from '@/plugins/file-download'
import { openLinkInBrowser } from '@/utils/open-link'

vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))
vi.mock('@/utils/open-link', () => ({ openAttachment: vi.fn(), openLinkInBrowser: vi.fn() }))
vi.mock('@/lib/shiki', () => ({
  getHighlighter: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
  resolveLang: (lang: string) => lang,
}))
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

const read = vi.fn()
const downloadUrl = vi.fn(
  (ref: string) => `https://server.test/api/attachment/download?${new URLSearchParams({ ref })}`,
)
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ attachment: { read, downloadUrl } }),
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenLinkInBrowser = vi.mocked(openLinkInBrowser)

function response(content: string): Response {
  return new Response(content, { headers: { 'Content-Length': String(content.length) } })
}

describe('MarkdownContent central Attachment links', () => {
  it('uses the SDK Server URL for canonical file and image refs', () => {
    render(
      <MarkdownContent content="[报告.pdf](attachment://att-report) ![图片.png](attachment://att-image)" />,
    )
    expect(screen.getByText('报告.pdf')).toHaveAttribute(
      'href',
      'https://server.test/api/attachment/download?ref=attachment%3A%2F%2Fatt-report',
    )
    expect(screen.getByAltText('图片.png')).toHaveAttribute(
      'src',
      'https://server.test/api/attachment/download?ref=attachment%3A%2F%2Fatt-image',
    )
  })

  it('leaves ordinary HTTP links outside the Attachment contract', () => {
    render(<MarkdownContent content="[外部链接](https://example.com/page)" />)
    expect(screen.getByText('外部链接')).toHaveAttribute('href', 'https://example.com/page')
  })

  it('emits a text preview target with the canonical ref and SDK URL', () => {
    const onPreviewRequest = vi.fn()
    render(
      <MarkdownContent
        content="[笔记.txt](attachment://att-note.txt)"
        onPreviewRequest={onPreviewRequest}
      />,
    )
    fireEvent.click(screen.getByText('笔记.txt'))
    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'text',
      filename: '笔记.txt',
      typeFilename: '笔记.txt',
      attachmentSrc: 'attachment://att-note.txt',
    })
  })
})

describe('TextAttachmentPreviewContent central actions', () => {
  const testAttachmentSrc = 'attachment://att-note.txt'

  beforeEach(() => {
    read.mockReset().mockResolvedValue(response('hello'))
    downloadUrl.mockClear()
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockOpenLinkInBrowser.mockClear()
    mockCopy.mockClear()
    mockRenderMermaid.mockReset().mockResolvedValue('<svg data-testid="mermaid-diagram"></svg>')
  })

  async function renderAndLoad(filename = 'test.txt') {
    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          filename,
          typeFilename: filename,
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
      />,
    )
    await screen.findByText('hello')
    fireEvent.click(screen.getByLabelText('更多操作'))
    await screen.findByText('用浏览器打开')
  }

  it('opens only the SDK-derived Server URL after explicit user action', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('用浏览器打开'))
    expect(downloadUrl).toHaveBeenCalledWith(testAttachmentSrc)
    expect(mockOpenLinkInBrowser).toHaveBeenCalledWith(
      'https://server.test/api/attachment/download?ref=attachment%3A%2F%2Fatt-note.txt',
    )
  })

  it('copies only the SDK-derived Server URL', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('复制链接'))
    expect(downloadUrl).toHaveBeenCalledWith(testAttachmentSrc)
    expect(mockCopy).toHaveBeenCalledWith(
      'https://server.test/api/attachment/download?ref=attachment%3A%2F%2Fatt-note.txt',
    )
  })

  it('downloads through the canonical ref and Attachment SDK', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('下载文件'))
    expect(downloadUrl).toHaveBeenCalledWith(testAttachmentSrc)
    expect(mockEnqueueDownload).toHaveBeenCalledWith({
      url: 'https://server.test/api/attachment/download?ref=attachment%3A%2F%2Fatt-note.txt',
      filename: 'test.txt',
    })
  })

  it('copies the canonical reference instead of a transport URL', async () => {
    await renderAndLoad('release [candidate].txt')
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith(
      '[release \\[candidate\\].txt](attachment://att-note.txt)',
    )
  })

  it('renders Markdown read by Attachment SDK', async () => {
    read.mockResolvedValue(response('```mermaid\ngraph TD\nA-->B\n```'))
    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          filename: 'diagram.md',
          typeFilename: 'diagram.md',
          attachmentSrc: 'attachment://att-diagram',
        }}
        onClose={vi.fn()}
      />,
    )
    expect(await screen.findByTestId('mermaid-diagram')).toBeInTheDocument()
    expect(read).toHaveBeenCalledWith('attachment://att-diagram', expect.any(AbortSignal))
    expect(mockRenderMermaid).toHaveBeenCalledOnce()
    expect(document.querySelector('.markdown-body')).toHaveClass('markdown-body-document')
  })
})
