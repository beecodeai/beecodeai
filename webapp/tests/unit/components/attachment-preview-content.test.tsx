import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ImagePreviewContent } from '@/components/attachment-preview/image-preview-content'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'
import { MarkdownContent } from '@/components/markdown/markdown-content'
import { enqueueDownload } from '@/plugins/file-download'
import { openLinkInBrowser } from '@/utils/open-link'

vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))
vi.mock('@/utils/open-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/open-link')>()),
  openAttachment: vi.fn(),
  openLinkInBrowser: vi.fn(),
}))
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
  (ref: string) =>
    `https://server.test/api/attachment/${ref.slice('mention://attachment/'.length)}`,
)
const readWorkfile = vi.fn()
const downloadWorkfileUrl = vi.fn(
  (ref: string) => `https://server.test/api/workfile/${ref.slice('mention://workfile/'.length)}`,
)
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      read: (ref: string, signal: AbortSignal) =>
        ref.startsWith('mention://workfile/') ? readWorkfile(ref, signal) : read(ref, signal),
      createAccessUrl: async (ref: string) => ({
        accessPath: ref.startsWith('mention://workfile/')
          ? downloadWorkfileUrl(ref)
          : downloadUrl(ref),
      }),
    },
    attachment: { read, downloadUrl },
    workfile: { read: readWorkfile, downloadUrl: downloadWorkfileUrl },
  }),
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenLinkInBrowser = vi.mocked(openLinkInBrowser)

function response(content: string): Response {
  return new Response(content, {
    headers: { 'Content-Length': String(content.length) },
  })
}

describe('MarkdownContent central Attachment links', () => {
  it('uses the SDK Server URL for canonical file and image refs', () => {
    const fileRef = 'mention://attachment/20260815/8b402b2c-5355-48d9-ab93-d3c3820c45d1.bin'
    const imageRef = 'mention://attachment/20260815/c578bc9c-85b7-4218-a303-0c8e83496f1c.bin'
    render(
      <MarkdownContent
        content={`[报告.pdf](${fileRef}) ![图片.png](${imageRef})`}
        fileAccessPaths={{
          [fileRef]: downloadUrl(fileRef),
          [imageRef]: downloadUrl(imageRef),
        }}
      />,
    )
    expect(screen.getByText('报告.pdf')).toHaveAttribute(
      'href',
      'https://server.test/api/attachment/20260815/8b402b2c-5355-48d9-ab93-d3c3820c45d1.bin?name=%E6%8A%A5%E5%91%8A.bin',
    )
    expect(screen.getByAltText('图片.png')).toHaveAttribute(
      'src',
      'https://server.test/api/attachment/20260815/c578bc9c-85b7-4218-a303-0c8e83496f1c.bin?name=%E5%9B%BE%E7%89%87.bin',
    )
  })

  it('leaves ordinary HTTP links outside the Attachment contract', () => {
    render(<MarkdownContent content="[外部链接](https://example.com/page)" />)
    expect(screen.getByText('外部链接')).toHaveAttribute('href', 'https://example.com/page')
  })

  it('uses the complete rendered Markdown link text as the filename', () => {
    const ref = 'mention://workfile/12/345.md'
    render(
      <MarkdownContent
        content={`[**实时报告**](${ref})`}
        fileAccessPaths={{ [ref]: downloadWorkfileUrl(ref) }}
      />,
    )
    expect(screen.getByText('实时报告').closest('a')).toHaveAttribute(
      'href',
      'https://server.test/api/workfile/12/345.md?name=%E5%AE%9E%E6%97%B6%E6%8A%A5%E5%91%8A.md',
    )
  })

  it('emits a text preview target with the probed response for text MIME', async () => {
    const onPreviewRequest = vi.fn()
    const probed = response('content')
    read.mockResolvedValue(probed)
    render(
      <MarkdownContent
        content="[笔记.txt](mention://attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt)"
        onPreviewRequest={onPreviewRequest}
      />,
    )
    fireEvent.click(screen.getByText('笔记.txt'))
    await waitFor(() => expect(onPreviewRequest).toHaveBeenCalledOnce())
    const call = onPreviewRequest.mock.calls[0][0] as Record<string, unknown>
    expect(call).toMatchObject({
      kind: 'text',
      filename: '笔记.txt',
      typeFilename: '20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt',
      attachmentSrc: 'mention://attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt',
      mode: 'text',
    })
    expect(call.response).toBe(probed)
    expect(call.abort).toBeInstanceOf(AbortController)
  })

  it('uses the live Workfile relay for text and image references', async () => {
    const onPreviewRequest = vi.fn()
    readWorkfile.mockResolvedValue(
      new Response('live', { headers: { 'content-length': '4', 'content-type': 'text/markdown' } }),
    )
    const textRef = 'mention://workfile/12/345.md'
    const imageRef = 'mention://workfile/12/346.png'
    render(
      <MarkdownContent
        content={`[方案](${textRef}) ![截图](${imageRef})`}
        enableImagePreview
        onPreviewRequest={onPreviewRequest}
        fileAccessPaths={{
          [textRef]: downloadWorkfileUrl(textRef),
          [imageRef]: downloadWorkfileUrl(imageRef),
        }}
      />,
    )

    expect(screen.getByText('方案')).toHaveAttribute(
      'href',
      'https://server.test/api/workfile/12/345.md?name=%E6%96%B9%E6%A1%88.md',
    )
    fireEvent.click(screen.getByText('方案'))
    await waitFor(() => expect(onPreviewRequest).toHaveBeenCalledOnce())
    expect(onPreviewRequest.mock.calls[0][0]).toMatchObject({
      kind: 'text',
      filename: '方案.md',
      typeFilename: '12/345.md',
      attachmentSrc: 'mention://workfile/12/345.md',
      mode: 'markdown',
    })

    expect(screen.getByAltText('截图')).toHaveAttribute(
      'src',
      'https://server.test/api/workfile/12/346.png?name=%E6%88%AA%E5%9B%BE.png',
    )
    fireEvent.click(screen.getByRole('button', { name: '截图' }))
    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'image',
      url: 'https://server.test/api/workfile/12/346.png?name=%E6%88%AA%E5%9B%BE.png',
      attachmentSrc: 'mention://workfile/12/346.png',
      alt: '截图',
      filename: '截图.png',
    })
  })

  it('shows a clear unavailable state when a Workfile image cannot be read', () => {
    const ref = 'mention://workfile/12/346.png'
    render(
      <MarkdownContent
        content={`![截图](${ref})`}
        fileAccessPaths={{ [ref]: downloadWorkfileUrl(ref) }}
      />,
    )

    fireEvent.error(screen.getByAltText('截图'))

    expect(screen.getByText('工作区文件当前不可用')).toBeInTheDocument()
    expect(screen.queryByAltText('截图')).not.toBeInTheDocument()
  })
})

describe('TextAttachmentPreviewContent central actions', () => {
  const testAttachmentSrc = 'mention://attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt'

  beforeEach(() => {
    read.mockReset().mockResolvedValue(response('hello'))
    readWorkfile.mockReset().mockResolvedValue(response('live'))
    downloadUrl.mockClear()
    downloadWorkfileUrl.mockClear()
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockOpenLinkInBrowser.mockClear()
    mockCopy.mockClear()
    mockRenderMermaid.mockReset().mockResolvedValue('<svg data-testid="mermaid-diagram"></svg>')
  })

  async function renderAndLoad(filename = 'test.txt', mode: 'markdown' | 'text' = 'text') {
    const abort = new AbortController()
    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          filename,
          typeFilename: filename,
          attachmentSrc: testAttachmentSrc,
          response: response('hello'),
          abort,
          mode,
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
    await waitFor(() =>
      expect(mockOpenLinkInBrowser).toHaveBeenCalledWith(
        'https://server.test/api/attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt?name=test.txt',
      ),
    )
  })

  it('copies only the SDK-derived Server URL', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('复制链接'))
    expect(downloadUrl).toHaveBeenCalledWith(testAttachmentSrc)
    await waitFor(() =>
      expect(mockCopy).toHaveBeenCalledWith(
        'https://server.test/api/attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt?name=test.txt',
      ),
    )
  })

  it('downloads through the canonical ref and Attachment SDK', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('下载文件'))
    expect(downloadUrl).toHaveBeenCalledWith(testAttachmentSrc)
    await waitFor(() =>
      expect(mockEnqueueDownload).toHaveBeenCalledWith({
        url: 'https://server.test/api/attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt?name=test.txt&download=1',
        filename: 'test.txt',
      }),
    )
  })

  it('copies the canonical reference instead of a transport URL', async () => {
    await renderAndLoad('release [candidate].txt')
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith(
      '[release \\[candidate\\].txt](mention://attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt)',
    )
  })

  it('copies the complete original text', async () => {
    const content = 'first line\nsecond line\nlast line'
    const abort = new AbortController()
    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          filename: 'test.txt',
          typeFilename: 'test.txt',
          attachmentSrc: testAttachmentSrc,
          response: response(content),
          abort,
          mode: 'text',
        }}
        onClose={vi.fn()}
      />,
    )
    await screen.findByText(/first line/)
    fireEvent.click(screen.getByLabelText('更多操作'))

    fireEvent.click(await screen.findByText('复制全文'))

    expect(mockCopy).toHaveBeenCalledWith(content)
  })

  it('renders Markdown from the probed response for text/markdown', async () => {
    const abort = new AbortController()
    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          filename: 'diagram.md',
          typeFilename: 'diagram.md',
          attachmentSrc: 'mention://attachment/20260815/f844b8a0-aa28-483a-ac3d-c6e81c71e054.md',
          response: response('```mermaid\ngraph TD\nA-->B\n```'),
          abort,
          mode: 'markdown',
        }}
        onClose={vi.fn()}
      />,
    )
    expect(await screen.findByTestId('mermaid-diagram')).toBeInTheDocument()
    expect(read).not.toHaveBeenCalled()
    expect(mockRenderMermaid).toHaveBeenCalledOnce()
    expect(document.querySelector('.markdown-body')).toHaveClass('markdown-body-document')
  })

  it('downloads a Workfile through its live Server relay', async () => {
    const abort = new AbortController()
    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          filename: 'live.md',
          typeFilename: '12/345.md',
          attachmentSrc: 'mention://workfile/12/345.md',
          response: response('live'),
          abort,
          mode: 'markdown',
        }}
        onClose={vi.fn()}
      />,
    )
    await screen.findByText('live')
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('下载文件'))

    expect(downloadWorkfileUrl).toHaveBeenCalledWith('mention://workfile/12/345.md')
    await waitFor(() =>
      expect(mockEnqueueDownload).toHaveBeenCalledWith({
        url: 'https://server.test/api/workfile/12/345.md?name=live.md&download=1',
        filename: 'live.md',
      }),
    )
  })
})

describe('ImagePreviewContent Workfile state', () => {
  it('replaces a failed live image with an unavailable message', () => {
    render(
      <ImagePreviewContent
        url="https://server.test/api/workfile/12/346.png"
        attachmentSrc="mention://workfile/12/346.png"
        alt="截图"
        onClose={vi.fn()}
      />,
    )

    fireEvent.error(screen.getByAltText('截图'))

    expect(screen.getByText('工作区文件当前不可用')).toBeInTheDocument()
  })

  it('shows title navigation in the toolbar and supports buttons and arrow keys', () => {
    const onPrevious = vi.fn()
    const onNext = vi.fn()
    render(
      <ImagePreviewContent
        url="https://example.com/second.png"
        filename="第二张.png"
        onClose={vi.fn()}
        navigation={{ index: 1, count: 3, onPrevious, onNext }}
      />,
    )

    expect(screen.getByText('第二张.png')).toBeInTheDocument()
    expect(screen.getByText('2/3')).toHaveClass('text-white/50')
    fireEvent.click(screen.getByRole('button', { name: '上一张图片' }))
    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }))
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    fireEvent.keyDown(window, { key: 'ArrowRight' })

    expect(onPrevious).toHaveBeenCalledTimes(2)
    expect(onNext).toHaveBeenCalledTimes(2)
  })

  it('does not consume arrow keys while the user is editing text', () => {
    const onPrevious = vi.fn()
    const onNext = vi.fn()
    render(
      <>
        <input aria-label="评论输入" />
        <ImagePreviewContent
          url="https://example.com/second.png"
          filename="第二张.png"
          onClose={vi.fn()}
          navigation={{ index: 1, count: 3, onPrevious, onNext }}
        />
      </>,
    )

    fireEvent.keyDown(screen.getByRole('textbox', { name: '评论输入' }), { key: 'ArrowLeft' })
    fireEvent.keyDown(screen.getByRole('textbox', { name: '评论输入' }), { key: 'ArrowRight' })

    expect(onPrevious).not.toHaveBeenCalled()
    expect(onNext).not.toHaveBeenCalled()
  })

  it('keeps unavailable boundary controls in place but disabled', () => {
    render(
      <ImagePreviewContent
        url="https://example.com/first.png"
        filename="第一张.png"
        onClose={vi.fn()}
        navigation={{ index: 0, count: 2, onPrevious: vi.fn(), onNext: vi.fn() }}
      />,
    )

    expect(screen.getByRole('button', { name: '上一张图片' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一张图片' })).toBeEnabled()
  })

  it('switches images on a horizontal touch swipe at the original scale', () => {
    const onNext = vi.fn()
    render(
      <ImagePreviewContent
        url="https://example.com/first.png"
        alt="第一张"
        onClose={vi.fn()}
        navigation={{ index: 0, count: 2, onPrevious: vi.fn(), onNext }}
      />,
    )

    const wrapper = screen.getByAltText('第一张').closest('.react-transform-wrapper')
    expect(wrapper).not.toBeNull()
    fireEvent.touchStart(wrapper!, { touches: [{ clientX: 280, clientY: 300 }] })
    fireEvent.touchMove(wrapper!, { touches: [{ clientX: 180, clientY: 304 }] })
    fireEvent.touchEnd(wrapper!, { changedTouches: [{ clientX: 180, clientY: 304 }] })

    expect(onNext).toHaveBeenCalledOnce()
  })
})
