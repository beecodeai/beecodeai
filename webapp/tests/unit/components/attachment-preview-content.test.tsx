import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
import { ImagePreviewContent } from '@/components/attachment-preview/image-preview-content'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'
import { MarkdownContent } from '@/components/markdown/markdown-content'
import { SdkError } from '@/lib/sdk/errors.js'
import { enqueueDownload } from '@/plugins/file-download'
import { pullRequestProjectionKey } from '@/services/pull-request-projection'
import { useTaskStore } from '@/services/task-store'
import { openLink } from '@/utils/open-link'

vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))
vi.mock('@/utils/open-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/open-link')>()),
  openAttachment: vi.fn(),
  openLink: vi.fn(),
}))
const { mockHighlightCode } = vi.hoisted(() => ({
  mockHighlightCode: vi.fn<(code: string, lang: string) => Promise<string | null>>(),
}))
vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100 * 1024,
  getHighlighter: () => Promise.resolve(null),
  highlightCode: (code: string, lang: string) => mockHighlightCode(code, lang),
  guessLangFromPath: () => 'text',
  guessPreviewLang: (filename: string) => (filename.endsWith('.ts') ? 'typescript' : 'text'),
  resolveLang: (lang: string) => lang,
}))

beforeEach(() => {
  mockHighlightCode.mockReset()
  mockHighlightCode.mockResolvedValue(null)
})
const { mockCopy, mockCreateAccessUrl, mockRenderMermaid, resolveLinks } = vi.hoisted(() => ({
  mockCopy: vi.fn(),
  mockCreateAccessUrl: vi.fn(),
  mockRenderMermaid: vi.fn(),
  resolveLinks: vi.fn(),
}))
vi.mock('@/lib/mermaid', () => ({
  renderMermaid: (...args: unknown[]) => mockRenderMermaid(...args),
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mockCopy, copied: false }),
}))
// PDF 渲染运行时（pdfjs-dist + worker）在单测里用替身，只验证预览分支与取数行为。
vi.mock('@/components/attachment-preview/pdf-preview-content', () => ({
  default: ({ pdfUrl }: { pdfUrl: string }) => <div data-testid="pdf-preview">{pdfUrl}</div>,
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
mockCreateAccessUrl.mockImplementation(async (ref: string) => ({
  accessPath: ref.startsWith('mention://workfile/') ? downloadWorkfileUrl(ref) : downloadUrl(ref),
}))
const mockFetch = vi.fn()
const mockGetMetadata = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: (ref: string) => mockCreateAccessUrl(ref),
      readAccess: mockFetch,
      getMetadata: mockGetMetadata,
    },
    attachment: { read, downloadUrl },
    workfile: { read: readWorkfile, downloadUrl: downloadWorkfileUrl },
    pullRequest: { resolveLinks },
  }),
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenLink = vi.mocked(openLink)

/** 内联图第一次加载失败先重签重试（旧 img 卸载、新 img 挂载），第二次失败才落到不可预览。 */
async function failMarkdownImageTwice(alt: string) {
  const first = screen.getByAltText(alt)
  fireEvent.error(first)
  await waitFor(() => expect(screen.getByAltText(alt)).not.toBe(first))
  fireEvent.error(screen.getByAltText(alt))
}

function response(content: string): Response {
  return new Response(content, {
    headers: { 'Content-Length': String(content.length) },
  })
}

describe('MarkdownContent central Attachment links', () => {
  beforeEach(() => {
    useActionSheetStore.getState().close()
    downloadUrl.mockClear()
    mockEnqueueDownload.mockClear()
  })

  it('uses the SDK Server URL for canonical file and image refs', () => {
    const fileRef = 'mention://attachment/1.bin'
    const imageRef = 'mention://attachment/2.bin'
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
      'https://server.test/api/attachment/1.bin?name=%E6%8A%A5%E5%91%8A.pdf',
    )
    expect(screen.getByAltText('图片.png')).toHaveAttribute(
      'src',
      'https://server.test/api/attachment/2.bin?name=%E5%9B%BE%E7%89%87.png',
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

  it('emits a text preview target with the canonical ref for previewable extensions', () => {
    const onPreviewRequest = vi.fn()
    render(
      <MarkdownContent
        content="[笔记.txt](mention://attachment/3.txt)"
        onPreviewRequest={onPreviewRequest}
      />,
    )
    fireEvent.click(screen.getByText('笔记.txt'))
    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'text',
      filename: '笔记.txt',
      typeFilename: '3.txt',
      attachmentSrc: 'mention://attachment/3.txt',
    })
  })

  it('opens the download confirmation for download-class refs without requesting a URL', () => {
    const ref = 'mention://attachment/4.zip'
    const onPreviewRequest = vi.fn()
    render(
      <MarkdownContent
        content={`[构建产物](${ref})`}
        onPreviewRequest={onPreviewRequest}
        fileAccessPaths={{
          [ref]: 'https://server.test/api/attachment/1.bin',
        }}
      />,
    )

    fireEvent.click(screen.getByText('构建产物'))

    expect(useActionSheetStore.getState().target).toEqual({
      kind: 'file',
      attachmentSrc: ref,
      filename: '构建产物.zip',
      typeFilename: '4.zip',
      actions: ['download', 'copy-link', 'copy-reference'],
    })
    expect(onPreviewRequest).not.toHaveBeenCalled()
    expect(downloadUrl).not.toHaveBeenCalled()
    expect(mockEnqueueDownload).not.toHaveBeenCalled()
  })

  it('asks for a file action sheet when no host provides onPreviewRequest', () => {
    const ref = 'mention://attachment/3.txt'
    render(<MarkdownContent content={`[笔记](${ref})`} />)

    fireEvent.click(screen.getByText('笔记'))

    expect(useActionSheetStore.getState().target).toEqual({
      kind: 'file',
      attachmentSrc: ref,
      filename: '笔记.txt',
      typeFilename: '3.txt',
      actions: ['preview', 'download', 'copy-link', 'copy-reference'],
    })
  })

  it('uses the live Workfile relay for text and image references', () => {
    const onPreviewRequest = vi.fn()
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
    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'text',
      filename: '方案.md',
      typeFilename: '12/345.md',
      attachmentSrc: 'mention://workfile/12/345.md',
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

  it('shows the fallback when a Workfile image cannot be read', async () => {
    const ref = 'mention://workfile/12/346.png'
    render(
      <MarkdownContent
        content={`![截图](${ref})`}
        fileAccessPaths={{ [ref]: downloadWorkfileUrl(ref) }}
      />,
    )

    await failMarkdownImageTwice('截图')

    expect(screen.getByText('无法预览此图片')).toBeInTheDocument()
    expect(screen.queryByAltText('截图')).not.toBeInTheDocument()
  })

  it('shows the fallback for an attachment image that fails to decode and keeps the preview clickable', async () => {
    const ref = 'mention://attachment/7.heic'
    const onPreviewRequest = vi.fn()
    render(
      <MarkdownContent
        content={`![照片](${ref})`}
        enableImagePreview
        onPreviewRequest={onPreviewRequest}
        fileAccessPaths={{ [ref]: downloadUrl(ref) }}
      />,
    )

    await failMarkdownImageTwice('照片')

    expect(screen.getByText('无法预览此图片')).toBeInTheDocument()
    fireEvent.click(screen.getByText('无法预览此图片'))
    expect(onPreviewRequest).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'image', attachmentSrc: ref }),
    )
  })
})

describe('TextAttachmentPreviewContent central actions', () => {
  const testAttachmentSrc = 'mention://attachment/3.txt'

  beforeEach(() => {
    read.mockReset().mockResolvedValue(response('hello'))
    readWorkfile.mockReset().mockResolvedValue(response('live'))
    mockFetch.mockReset().mockResolvedValue(response('hello'))
    mockGetMetadata.mockReset().mockResolvedValue({
      mediaType: 'text/plain',
      sizeBytes: 5,
      filename: 'test.txt',
    })
    downloadUrl.mockClear()
    downloadWorkfileUrl.mockClear()
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockOpenLink.mockClear()
    mockCopy.mockClear()
    mockRenderMermaid.mockReset().mockResolvedValue('<svg data-testid="mermaid-diagram"></svg>')
    resolveLinks.mockReset().mockResolvedValue({ items: [] })
    useTaskStore.setState({ pullRequestStates: {} })
  })

  async function renderAndLoad(filename = 'test.txt') {
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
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
    await screen.findByText('访问网页')
  }

  it('opens only the SDK-derived Server URL after explicit user action', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('访问网页'))
    expect(downloadUrl).toHaveBeenCalledWith(testAttachmentSrc)
    await waitFor(() =>
      expect(mockOpenLink).toHaveBeenCalledWith(
        'https://server.test/api/attachment/3.txt?name=test.txt',
      ),
    )
  })

  it('copies only the SDK-derived Server URL', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('复制链接'))
    expect(downloadUrl).toHaveBeenCalledWith(testAttachmentSrc)
    await waitFor(() =>
      expect(mockCopy).toHaveBeenCalledWith(
        'https://server.test/api/attachment/3.txt?name=test.txt',
      ),
    )
  })

  it('downloads through the canonical ref and Attachment SDK', async () => {
    await renderAndLoad()
    fireEvent.click(screen.getByText('下载文件'))
    expect(downloadUrl).toHaveBeenCalledWith(testAttachmentSrc)
    await waitFor(() =>
      expect(mockEnqueueDownload).toHaveBeenCalledWith({
        url: 'https://server.test/api/attachment/3.txt?name=test.txt&download=1',
        filename: 'test.txt',
      }),
    )
  })

  it('copies the canonical reference instead of a transport URL', async () => {
    await renderAndLoad('release [candidate].txt')
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith(
      '[release \\[candidate\\].txt](mention://attachment/3.txt)',
    )
  })

  it('copies the complete original text', async () => {
    const content = 'first line\nsecond line\nlast line'
    mockFetch.mockResolvedValue(response(content))
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'test.txt',
          typeFilename: 'test.txt',
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
      />,
    )
    await screen.findByText(/first line/)
    fireEvent.click(screen.getByLabelText('更多操作'))

    fireEvent.click(await screen.findByText('复制全文'))

    expect(mockCopy).toHaveBeenCalledWith(content)
  })

  it('renders Markdown from the SDK response for markdown MIME', async () => {
    mockGetMetadata.mockResolvedValue({
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 21,
      filename: 'diagram.md',
    })
    mockFetch.mockResolvedValue(
      new Response('```mermaid\ngraph TD\nA-->B\n```', {
        headers: {
          'Content-Length': '21',
          'content-type': 'text/markdown; charset=utf-8',
        },
      }),
    )
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'diagram.md',
          typeFilename: 'diagram.md',
          attachmentSrc: 'mention://attachment/5.md',
        }}
        onClose={vi.fn()}
      />,
    )
    expect(await screen.findByTestId('mermaid-diagram')).toBeInTheDocument()
    expect(mockRenderMermaid).toHaveBeenCalledOnce()
    expect(document.querySelector('.markdown-body')).toHaveClass('markdown-body-document')
  })

  it('shows the global PR merging state for a Markdown attachment PR link', async () => {
    const link = {
      href: 'https://github.com/acme/app/pull/42',
      canonicalUrl: 'https://github.com/acme/app/pull/42',
      platform: 'github',
      host: 'github.com',
      repositoryPath: 'acme/app',
      number: 42,
    }
    resolveLinks.mockResolvedValue({ items: [link] })
    useTaskStore.setState({
      pullRequestStates: {
        [pullRequestProjectionKey(link)]: {
          state: 'open',
          lastRefreshedAt: 1,
          merging: true,
        },
      },
    })
    mockGetMetadata.mockResolvedValue({
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 46,
      filename: 'report.md',
    })
    mockFetch.mockResolvedValue(
      new Response('[PR #42](https://github.com/acme/app/pull/42)', {
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
      }),
    )
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'report.md',
          typeFilename: 'report.md',
          attachmentSrc: 'mention://attachment/5.md',
        }}
        onClose={vi.fn()}
        onPullRequestClick={vi.fn()}
      />,
    )
    expect(await screen.findByText('合并中')).toBeInTheDocument()
  })

  it('keeps Markdown attachment resources inside the task preview flow', async () => {
    const onPreviewRequest = vi.fn()
    const onMentionClick = vi.fn()
    const onPullRequestClick = vi.fn()
    const nestedRef = 'mention://attachment/6.md'
    const imageRef = 'mention://attachment/7.png'
    mockGetMetadata.mockResolvedValue({
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 100,
      filename: 'index.md',
    })
    const pullRequest = {
      href: 'https://github.com/acme/repo/pull/42',
      canonicalUrl: 'https://github.com/acme/repo/pull/42',
      platform: 'github',
      host: 'github.com',
      repositoryPath: 'acme/repo',
      number: 42,
    }
    mockFetch.mockResolvedValue(
      new Response(
        `[子文档](${nestedRef})\n\n![架构图](${imageRef})\n\n[任务](mention://task/7)\n\n[PR](${pullRequest.href})`,
        { headers: { 'content-type': 'text/markdown; charset=utf-8' } },
      ),
    )
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'index.md',
          typeFilename: 'index.md',
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
        onPreviewRequest={onPreviewRequest}
        onMentionClick={onMentionClick}
        pullRequestLinks={[pullRequest]}
        onPullRequestClick={onPullRequestClick}
      />,
    )

    const imageButton = await screen.findByRole('button', { name: '架构图' })
    fireEvent.click(screen.getByText('子文档'))
    expect(onPreviewRequest).toHaveBeenLastCalledWith({
      kind: 'text',
      attachmentSrc: nestedRef,
      filename: '子文档.md',
      typeFilename: '6.md',
    })

    fireEvent.click(imageButton)
    expect(onPreviewRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'image',
        attachmentSrc: imageRef,
        filename: '架构图.png',
      }),
      {
        gallery: [
          expect.objectContaining({
            kind: 'image',
            attachmentSrc: imageRef,
            filename: '架构图.png',
            galleryKey: expect.stringMatching(/:\d+$/),
          }),
        ],
      },
    )

    fireEvent.click(screen.getByText('任务'))
    expect(onMentionClick).toHaveBeenCalledWith({ type: 'task', id: '7' })

    fireEvent.click(screen.getByRole('button', { name: 'GitHub 变更 acme/repo 42' }))
    expect(onPullRequestClick).toHaveBeenCalledWith(pullRequest)
  })

  it('delegates Mermaid full-screen preview to the attachment preview owner', async () => {
    const onPreviewRequest = vi.fn()
    mockGetMetadata.mockResolvedValue({
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 21,
      filename: 'diagram.md',
    })
    mockFetch.mockResolvedValue(
      new Response('```mermaid\ngraph TD\nA-->B\n```', {
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
      }),
    )
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'diagram.md',
          typeFilename: 'diagram.md',
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
        onPreviewRequest={onPreviewRequest}
      />,
    )

    await screen.findByTestId('mermaid-diagram')
    fireEvent.click(screen.getByRole('button', { name: '全屏查看 Mermaid 图表' }))

    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'mermaid',
      svgContent: '<svg data-testid="mermaid-diagram"></svg>',
      title: 'Mermaid 图表',
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('renders an HTML attachment in an iframe without reading the body', async () => {
    mockGetMetadata.mockResolvedValue({
      mediaType: 'text/html; charset=utf-8',
      sizeBytes: 2048,
      filename: 'prototype.html',
    })
    const { container } = render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'prototype.html',
          typeFilename: 'prototype.html',
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
      />,
    )

    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    expect(container.querySelector('iframe')).toHaveAttribute(
      'src',
      'https://server.test/api/attachment/3.txt',
    )
    // HTML 只用元数据分流，不读正文
    expect(mockFetch).not.toHaveBeenCalled()
    expect(screen.queryByText('原文模式')).not.toBeInTheDocument()
    expect(screen.queryByText('复制全文')).not.toBeInTheDocument()
  })

  it('renders a PDF attachment through the in-app viewer without reading the body', async () => {
    mockGetMetadata.mockResolvedValue({
      mediaType: 'application/pdf',
      sizeBytes: 4096,
      filename: 'report.pdf',
    })
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'report.pdf',
          typeFilename: 'report.pdf',
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
      />,
    )

    const pdf = await screen.findByTestId('pdf-preview')
    expect(pdf).toHaveTextContent('https://server.test/api/attachment/3.txt')
    // PDF 只用元数据分流，不读正文
    expect(mockFetch).not.toHaveBeenCalled()
    expect(screen.queryByText('原文模式')).not.toBeInTheDocument()
  })

  it('代码文件菜单提供自动换行，阅读与原文共用开关且始终可滚动', async () => {
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'test.ts',
          typeFilename: 'test.ts',
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
      />,
    )
    await screen.findByText('hello')
    const readingDefault = document.querySelector('[data-testid="highlighted-code"]')
    expect(readingDefault?.className).toContain('overflow-auto')
    expect(readingDefault?.className).toContain('whitespace-pre')

    fireEvent.click(screen.getByLabelText('更多操作'))
    const wrapItem = await screen.findByText('自动换行')

    fireEvent.click(wrapItem)
    await waitFor(() => {
      const reading = document.querySelector('[data-testid="highlighted-code"]')
      expect(reading?.className).toContain('whitespace-pre-wrap')
      expect(reading?.className).toContain('overflow-auto')
    })

    // 切到原文模式也必须跟随开关，且保留滚动容器
    fireEvent.click(screen.getByText('原文模式'))
    await waitFor(() => {
      const raw = document.querySelector('[data-testid="raw-source"]')
      expect(raw?.className).toContain('whitespace-pre-wrap')
      expect(raw?.className).toContain('overflow-auto')
    })

    // 再关掉开关：原文恢复不换行并可横向滚动
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('自动换行'))
    await waitFor(() => {
      const raw = document.querySelector('[data-testid="raw-source"]')
      expect(raw?.className).toContain('whitespace-pre')
      expect(raw?.className).not.toContain('whitespace-pre-wrap')
      expect(raw?.className).toContain('overflow-auto')
    })
  })

  it('未识别扩展名的 .bean 文本附件同样有自动换行，默认不换行且原文可滚动', async () => {
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'config.bean',
          typeFilename: 'config.bean',
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
      />,
    )
    await screen.findByText('hello')
    const reading = document.querySelector('[data-testid="highlighted-code"]')
    expect(reading?.className).toContain('overflow-auto')
    expect(reading?.className).toContain('whitespace-pre')
    expect(reading?.className).not.toContain('whitespace-pre-wrap')

    fireEvent.click(screen.getByLabelText('更多操作'))
    expect(await screen.findByText('自动换行')).toBeInTheDocument()

    fireEvent.click(screen.getByText('原文模式'))
    await waitFor(() => {
      const raw = document.querySelector('[data-testid="raw-source"]')
      expect(raw?.className).toContain('overflow-auto')
      expect(raw?.className).toContain('whitespace-pre')
      expect(raw?.className).not.toContain('whitespace-pre-wrap')
    })

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('自动换行'))
    await waitFor(() => {
      const raw = document.querySelector('[data-testid="raw-source"]')
      expect(raw?.className).toContain('overflow-auto')
      expect(raw?.className).toContain('whitespace-pre-wrap')
    })
  })

  it('阅读态 HighlightedCode 高亮成功分支开启换行后仍保留 overflow-auto', async () => {
    mockHighlightCode.mockResolvedValue('<pre class="shiki"><code>highlighted</code></pre>')
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'test.ts',
          typeFilename: 'test.ts',
          attachmentSrc: testAttachmentSrc,
        }}
        onClose={vi.fn()}
      />,
    )
    await waitFor(() => expect(document.querySelector('.shiki')).not.toBeNull())
    const reading = document.querySelector('[data-testid="highlighted-code"]')
    expect(reading?.className).toContain('overflow-auto')
    expect(reading?.className).toContain('[&>pre]:!whitespace-pre')

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('自动换行'))
    await waitFor(() => {
      const wrapped = document.querySelector('[data-testid="highlighted-code"]')
      expect(wrapped?.className).toContain('overflow-auto')
      expect(wrapped?.className).toContain('[&>pre]:!whitespace-pre-wrap')
    })
  })

  it('downloads a Workfile through its live Server relay', async () => {
    mockGetMetadata.mockResolvedValue({
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 4,
      filename: 'live.md',
    })
    mockFetch.mockResolvedValue(
      new Response('live', {
        headers: {
          'Content-Length': '4',
          'content-type': 'text/markdown; charset=utf-8',
        },
      }),
    )
    render(
      <TextAttachmentPreviewContent
        contentWidth="full"
        target={{
          kind: 'text',
          filename: 'live.md',
          typeFilename: '12/345.md',
          attachmentSrc: 'mention://workfile/12/345.md',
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

describe('ImagePreviewContent fallback state', () => {
  beforeEach(() => {
    mockCopy.mockClear()
    mockGetMetadata.mockReset()
    mockCreateAccessUrl.mockClear()
  })

  /**
   * 预览第一次加载失败先重签重试（不查元数据），第二次失败才走元数据探测。
   * 重签返回不同 URL，确保重试真的重新加载。
   */
  async function failPreviewImageTwice(alt: string, resignedAccessPath: string) {
    mockCreateAccessUrl.mockResolvedValueOnce({ accessPath: resignedAccessPath })
    fireEvent.error(screen.getByAltText(alt))
    await waitFor(() =>
      expect(screen.getByAltText(alt).getAttribute('src')).toContain('accessToken=1.1700000000'),
    )
    expect(mockGetMetadata).not.toHaveBeenCalled()
    fireEvent.error(screen.getByAltText(alt))
  }

  it('重签返回相同 URL 时仍强制重新加载，再失败才探测元数据', async () => {
    mockGetMetadata.mockReturnValueOnce(new Promise(() => {}))
    mockCreateAccessUrl.mockResolvedValueOnce({
      accessPath: 'https://server.test/api/attachment/7.heic',
    })
    render(
      <ImagePreviewContent
        url="https://server.test/api/attachment/7.heic?name=%E7%85%A7%E7%89%87.heic"
        attachmentSrc="mention://attachment/7.heic"
        filename="照片.heic"
        alt="照片"
        onClose={vi.fn()}
      />,
    )

    const first = screen.getByAltText('照片')
    fireEvent.error(first)

    // 同一秒重签得到的 URL 与当前完全相同：仍必须卸载重挂、让浏览器重新请求。
    await waitFor(() => expect(screen.getByAltText('照片')).not.toBe(first))
    expect(mockCreateAccessUrl).toHaveBeenCalledTimes(1)
    expect(mockGetMetadata).not.toHaveBeenCalled()

    fireEvent.error(screen.getByAltText('照片'))
    expect(screen.getByText('正在确认原因…')).toBeInTheDocument()
    expect(mockGetMetadata).toHaveBeenCalledTimes(1)
  })

  it('shows the server reason when the access URL cannot be resolved', async () => {
    mockCreateAccessUrl.mockRejectedValueOnce(new SdkError('附件不存在', 404, 'ObjectNotFound'))
    render(
      <ImagePreviewContent
        url="mention://attachment/9.heic"
        attachmentSrc="mention://attachment/9.heic"
        filename="照片.heic"
        alt="照片"
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByText('附件读取失败')).toBeInTheDocument()
    expect(screen.getByText('附件不存在（错误码：ObjectNotFound）')).toBeInTheDocument()
  })

  it('shows the checking state while the metadata probe is pending', async () => {
    mockGetMetadata.mockReturnValueOnce(new Promise(() => {}))
    render(
      <ImagePreviewContent
        url="https://server.test/api/attachment/7.heic"
        attachmentSrc="mention://attachment/7.heic"
        filename="照片.heic"
        alt="照片"
        onClose={vi.fn()}
      />,
    )

    await failPreviewImageTwice(
      '照片',
      'https://server.test/api/attachment/7.heic?accessToken=1.1700000000.abcdefghijklmnopqrstuv',
    )

    expect(screen.getByText('正在确认原因…')).toBeInTheDocument()
  })

  it('shows the format message and keeps the download entry when the file is reachable but undecodable', async () => {
    mockGetMetadata.mockResolvedValueOnce({
      mediaType: 'image/heic',
      sizeBytes: 1024,
      filename: '照片.heic',
    })
    render(
      <ImagePreviewContent
        url="https://server.test/api/attachment/7.heic"
        attachmentSrc="mention://attachment/7.heic"
        filename="照片.heic"
        alt="照片"
        onClose={vi.fn()}
      />,
    )

    await failPreviewImageTwice(
      '照片',
      'https://server.test/api/attachment/7.heic?accessToken=1.1700000000.abcdefghijklmnopqrstuv',
    )

    expect(await screen.findByText('无法预览此图片')).toBeInTheDocument()
    expect(
      screen.getByText('当前客户端不支持 HEIC 格式，可下载后用其他应用打开。'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('更多操作'))
    expect(screen.getByText('下载图片')).toBeInTheDocument()
  })

  it('falls back to mediaType when the filename has no extension', async () => {
    mockGetMetadata.mockResolvedValueOnce({
      mediaType: 'image/tiff',
      sizeBytes: 1024,
      filename: 'scan',
    })
    render(
      <ImagePreviewContent
        url="https://server.test/api/attachment/8.tiff"
        attachmentSrc="mention://attachment/8.tiff"
        filename="scan"
        alt="scan"
        onClose={vi.fn()}
      />,
    )

    await failPreviewImageTwice(
      'scan',
      'https://server.test/api/attachment/8.tiff?accessToken=1.1700000000.abcdefghijklmnopqrstuv',
    )

    expect(await screen.findByText('无法预览此图片')).toBeInTheDocument()
    expect(
      screen.getByText('当前客户端不支持 TIFF 格式，可下载后用其他应用打开。'),
    ).toBeInTheDocument()
  })

  it('shows the workfile title with the server reason when the metadata probe fails', async () => {
    mockGetMetadata.mockRejectedValueOnce(
      new SdkError('工作区文件所在电脑离线', 503, 'ComputerOffline'),
    )
    render(
      <ImagePreviewContent
        url="https://server.test/api/workfile/12/346.png"
        attachmentSrc="mention://workfile/12/346.png"
        alt="截图"
        onClose={vi.fn()}
      />,
    )

    await failPreviewImageTwice(
      '截图',
      'https://server.test/api/workfile/12/346.png?accessToken=1.1700000000.abcdefghijklmnopqrstuv',
    )

    expect(await screen.findByText('工作区文件当前不可用')).toBeInTheDocument()
    expect(
      screen.getByText('工作区文件所在电脑离线（错误码：ComputerOffline）'),
    ).toBeInTheDocument()
    expect(mockGetMetadata).toHaveBeenCalledWith('mention://workfile/12/346.png')
  })

  it('offers annotation only for hosted file refs and passes the resolved URL', async () => {
    const onAnnotateImage = vi.fn()
    render(
      <ImagePreviewContent
        url="mention://attachment/2.png"
        attachmentSrc="mention://attachment/2.png"
        filename="图.png"
        alt="图"
        onClose={vi.fn()}
        onAnnotateImage={onAnnotateImage}
      />,
    )

    await waitFor(() =>
      expect(screen.getByAltText('图').getAttribute('src')).toContain(
        'https://server.test/api/attachment/2.png',
      ),
    )
    fireEvent.load(screen.getByAltText('图'))
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('图片标注'))
    expect(onAnnotateImage).toHaveBeenCalledWith({
      src: expect.stringContaining('https://server.test/api/attachment/2.png'),
      name: '图.png',
      ref: 'mention://attachment/2.png',
    })
  })

  it('uses 图片 as the annotation name when the file has no name', async () => {
    const onAnnotateImage = vi.fn()
    render(
      <ImagePreviewContent
        url="mention://attachment/2.png"
        attachmentSrc="mention://attachment/2.png"
        onClose={vi.fn()}
        onAnnotateImage={onAnnotateImage}
      />,
    )

    await waitFor(() =>
      expect(screen.getByAltText('预览').getAttribute('src')).toContain(
        'https://server.test/api/attachment/2.png',
      ),
    )
    fireEvent.load(screen.getByAltText('预览'))
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('图片标注'))
    expect(onAnnotateImage).toHaveBeenCalledWith({
      src: expect.stringContaining('https://server.test/api/attachment/2.png'),
      name: '图片',
      ref: 'mention://attachment/2.png',
    })
  })

  it('does not offer annotation for an external HTTP image', async () => {
    render(
      <ImagePreviewContent
        url="https://example.com/photo.png"
        alt="外链"
        onClose={vi.fn()}
        onAnnotateImage={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    expect(screen.queryByText('图片标注')).not.toBeInTheDocument()
  })

  it('leaves a non file-reference image untouched and never probes metadata', () => {
    render(<ImagePreviewContent url="https://example.com/photo.png" alt="外链" onClose={vi.fn()} />)

    fireEvent.error(screen.getByAltText('外链'))

    expect(screen.getByAltText('外链')).toBeInTheDocument()
    expect(mockGetMetadata).not.toHaveBeenCalled()
  })

  it('shows title navigation in a white toolbar and switches only through its buttons', () => {
    const onPrevious = vi.fn()
    const onNext = vi.fn()
    const { container } = render(
      <ImagePreviewContent
        url="https://example.com/second.png"
        filename="第二张.png"
        onClose={vi.fn()}
        navigation={{ index: 1, count: 3, onPrevious, onNext }}
      />,
    )

    expect(container.firstElementChild).toHaveClass('bg-white')
    expect(screen.getByText('第二张.png')).toBeInTheDocument()
    expect(screen.getByText('第二张.png').closest('.border-b')).toHaveClass('bg-white')
    expect(screen.getByText('2/3')).toHaveClass('text-slate-400')
    fireEvent.click(screen.getByRole('button', { name: '上一张图片' }))
    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }))
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    fireEvent.keyDown(window, { key: 'ArrowRight' })

    expect(onPrevious).toHaveBeenCalledOnce()
    expect(onNext).toHaveBeenCalledOnce()
  })

  it('keeps unavailable boundary controls in place but disabled', () => {
    render(
      <ImagePreviewContent
        url="https://example.com/first.png"
        filename="第一张.png"
        onClose={vi.fn()}
        navigation={{
          index: 0,
          count: 2,
          onPrevious: vi.fn(),
          onNext: vi.fn(),
        }}
      />,
    )

    expect(screen.getByRole('button', { name: '上一张图片' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一张图片' })).toBeEnabled()
  })

  it('does not switch images on a horizontal touch swipe', () => {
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
    fireEvent.touchStart(wrapper!, {
      touches: [{ clientX: 280, clientY: 300 }],
    })
    fireEvent.touchMove(wrapper!, {
      touches: [{ clientX: 180, clientY: 304 }],
    })
    fireEvent.touchEnd(wrapper!, {
      changedTouches: [{ clientX: 180, clientY: 304 }],
    })

    expect(onNext).not.toHaveBeenCalled()
  })

  it('copies an image reference with escaped Markdown link text', () => {
    render(
      <ImagePreviewContent
        url="https://example.com/photo.png"
        attachmentSrc="mention://attachment/7.png"
        filename="release [candidate].png"
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith(
      '![release \\[candidate\\].png](mention://attachment/7.png)',
    )
  })

  it('copies the signed image link through the file SDK', async () => {
    render(
      <ImagePreviewContent
        url="https://example.com/photo.png"
        attachmentSrc="mention://attachment/7.png"
        filename="架构图.png"
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('复制链接'))
    await waitFor(() =>
      expect(mockCopy).toHaveBeenCalledWith(
        'https://server.test/api/attachment/7.png?name=%E6%9E%B6%E6%9E%84%E5%9B%BE.png',
      ),
    )
  })

  it('copies a Workfile image reference', () => {
    render(
      <ImagePreviewContent
        url="https://server.test/api/workfile/12/346.png"
        attachmentSrc="mention://workfile/12/346.png"
        filename="截图.png"
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith('![截图.png](mention://workfile/12/346.png)')
  })

  it('falls back to 图片 when the image has no display name', () => {
    render(
      <ImagePreviewContent
        url="https://example.com/photo.png"
        attachmentSrc="mention://attachment/7.png"
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith('![图片](mention://attachment/7.png)')
  })

  it('copies the raw address when an image has no canonical file reference', () => {
    render(
      <ImagePreviewContent
        url="https://example.com/photo.png"
        filename="照片.png"
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    expect(screen.queryByText('下载图片')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('复制链接'))
    expect(mockCopy).toHaveBeenCalledWith('https://example.com/photo.png')
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith('![照片.png](https://example.com/photo.png)')
  })

  it('copies a non-canonical mention image reference for debugging', () => {
    render(
      <ImagePreviewContent
        url="mention://workfile/2/2/881.png.png"
        alt="穿透购买选项"
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith('![穿透购买选项](mention://workfile/2/2/881.png.png)')
  })

  it('hides the image menu for data URLs without a copyable address', () => {
    render(<ImagePreviewContent url="data:image/png;base64,AAAA" onClose={vi.fn()} />)
    expect(screen.queryByLabelText('更多操作')).not.toBeInTheDocument()
  })
})
