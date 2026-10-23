import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskAttachmentPreview } from '@/components/attachment-preview/task-attachment-preview'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { enqueueDownload } from '@/plugins/file-download'
import { openLink } from '@/utils/open-link'

vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100 * 1024,
  getHighlighter: () => Promise.resolve(null),
  highlightCode: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
  guessPreviewLang: () => 'text',
}))
vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))
vi.mock('@/utils/open-link', () => ({ openLink: vi.fn() }))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenLink = vi.mocked(openLink)
const createAccessUrl = vi.fn()
const mockFetch = vi.fn()
const getMetadata = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: { createAccessUrl, readAccess: mockFetch, getMetadata },
  }),
}))

const SERVER_URL = 'https://server.test/api/attachment/1.bin'

function response(content: string, length = content.length): Response {
  return new Response(content, {
    headers: { 'Content-Length': String(length), 'content-type': 'text/plain' },
  })
}

function textTarget(
  overrides?: Partial<Extract<AttachmentPreviewTarget, { kind: 'text' }>>,
): Extract<AttachmentPreviewTarget, { kind: 'text' }> {
  return {
    kind: 'text',
    attachmentSrc: 'mention://attachment/1.bin',
    filename: 'note.txt',
    typeFilename: 'note.txt',
    ...overrides,
  }
}

describe('TaskAttachmentPreview', () => {
  beforeEach(() => {
    createAccessUrl.mockReset().mockImplementation(async (ref: string) => ({
      accessPath: `https://server.test/api/attachment/${ref.slice('mention://attachment/'.length)}`,
    }))
    mockFetch.mockReset().mockResolvedValue(response('hello preview'))
    getMetadata
      .mockReset()
      .mockResolvedValue({ mediaType: 'text/plain', sizeBytes: 13, filename: 'note.txt' })
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockOpenLink.mockClear()
  })

  it('renders a canonical text attachment inside the task region', async () => {
    render(
      <div data-testid="region">
        <TaskAttachmentPreview target={textTarget()} onClose={vi.fn()} />
      </div>,
    )

    expect(await screen.findByText('hello preview')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByLabelText('附件预览').parentElement).toHaveAttribute('data-testid', 'region')
  })

  it('renders Markdown in reading mode and switches to raw source', async () => {
    getMetadata.mockResolvedValue({
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 15,
      filename: 'README.md',
    })
    mockFetch.mockResolvedValue(
      new Response('# Preview title', {
        headers: {
          'Content-Length': '15',
          'content-type': 'text/markdown; charset=utf-8',
        },
      }),
    )
    render(
      <TaskAttachmentPreview
        target={textTarget({
          attachmentSrc: 'mention://attachment/2.bin',
          filename: 'README.md',
          typeFilename: 'readme.md',
        })}
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByRole('heading', { name: 'Preview title' })).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByRole('button', { name: '原文模式' }))
    expect(screen.getByText('# Preview title')).toBeInTheDocument()
  })

  it('renders a non-Markdown code file as plain source text in raw mode', async () => {
    const source = 'const value = 1'
    getMetadata.mockResolvedValue({
      mediaType: 'text/typescript; charset=utf-8',
      sizeBytes: source.length,
      filename: 'main.ts',
    })
    mockFetch.mockResolvedValue(
      new Response(source, {
        headers: {
          'Content-Length': String(source.length),
          'content-type': 'text/typescript; charset=utf-8',
        },
      }),
    )
    render(
      <TaskAttachmentPreview
        target={textTarget({
          attachmentSrc: 'mention://attachment/4.bin',
          filename: 'main.ts',
          typeFilename: 'main.ts',
        })}
        onClose={vi.fn()}
      />,
    )

    // 阅读模式：走高亮，没有纯文本源码块（回归点）
    await screen.findByLabelText('更多操作')
    expect(screen.queryByTestId('raw-source')).not.toBeInTheDocument()
    // 原文模式：显示纯文本源码
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByRole('button', { name: '原文模式' }))
    expect(screen.getByTestId('raw-source')).toHaveTextContent(source)
  })

  it('downloads text and image attachments only through SDK-derived Server URLs', async () => {
    const text = textTarget()
    const { rerender } = render(<TaskAttachmentPreview target={text} onClose={vi.fn()} />)
    await screen.findByText('hello preview')
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('下载文件'))
    expect(createAccessUrl).toHaveBeenCalledWith(text.attachmentSrc)
    await waitFor(() =>
      expect(mockEnqueueDownload).toHaveBeenCalledWith({
        url: `${SERVER_URL}?name=note.txt&download=1`,
        filename: 'note.txt',
      }),
    )

    const imageUrl = 'https://server.test/api/attachment/3.bin'
    rerender(
      <TaskAttachmentPreview
        target={{
          kind: 'image',
          attachmentSrc: 'mention://attachment/3.bin',
          url: imageUrl,
          alt: 'photo.png',
        }}
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByRole('button', { name: '下载图片' }))
    await waitFor(() =>
      expect(mockEnqueueDownload).toHaveBeenLastCalledWith({
        url: 'https://server.test/api/attachment/3.bin?name=photo.png&download=1',
        filename: 'photo.png',
      }),
    )
  })

  it('does not offer central download for non-Attachment images', () => {
    render(
      <TaskAttachmentPreview
        target={{
          kind: 'image',
          url: 'data:image/png;base64,AAAA',
          alt: 'preview.png',
        }}
        onClose={vi.fn()}
      />,
    )
    expect(screen.queryByLabelText('更多操作')).not.toBeInTheDocument()
  })

  it('hands an oversized text attachment to the external flow instead of an inline error', async () => {
    createAccessUrl.mockResolvedValue({
      accessPath: 'https://server.test/api/attachment/4.bin?name=large.txt',
    })
    getMetadata.mockResolvedValue({
      mediaType: 'text/plain',
      sizeBytes: 2 * 1024 * 1024 + 1,
      filename: 'large.txt',
    })
    const onClose = vi.fn()
    render(
      <TaskAttachmentPreview
        target={textTarget({
          attachmentSrc: 'mention://attachment/4.bin',
          filename: 'large.txt',
          typeFilename: 'large.txt',
        })}
        onClose={onClose}
      />,
    )

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(screen.queryByText('文件超过 2 MiB 文本预览上限')).not.toBeInTheDocument()
    expect(mockOpenLink).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('clears stale text while a replacement probed response is loading', async () => {
    let resolveSecond!: (value: Response) => void
    const second = new Promise<Response>((resolve) => {
      resolveSecond = resolve
    })
    const first = textTarget({
      attachmentSrc: 'mention://attachment/5.bin',
      filename: 'first.txt',
    })
    mockFetch.mockResolvedValueOnce(response('first content'))
    const { rerender } = render(<TaskAttachmentPreview target={first} onClose={vi.fn()} />)
    expect(await screen.findByText('first content')).toBeInTheDocument()

    mockFetch.mockReturnValue(second as Response)
    rerender(
      <TaskAttachmentPreview
        target={{
          ...first,
          attachmentSrc: 'mention://attachment/6.bin',
          filename: 'second.txt',
        }}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('加载中...')).toBeInTheDocument()
    expect(screen.queryByText('first content')).not.toBeInTheDocument()
    resolveSecond(response('second content'))
    expect(await screen.findByText('second content')).toBeInTheDocument()
  })

  it('does not reread the same probed response when its host rerenders', async () => {
    const readerSpy = vi.fn()
    const probed = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello preview'))
          controller.close()
        },
      }),
      { headers: { 'content-length': '13', 'content-type': 'text/plain' } },
    )
    const originalGetReader = probed.body!.getReader.bind(probed.body)
    vi.spyOn(probed.body!, 'getReader').mockImplementation(((...args: unknown[]) => {
      readerSpy()
      return (originalGetReader as (...a: unknown[]) => unknown)(...args)
    }) as never)
    mockFetch.mockResolvedValue(probed)

    const target = textTarget()
    const { rerender } = render(<TaskAttachmentPreview target={target} onClose={vi.fn()} />)
    await screen.findByText('hello preview')
    rerender(<TaskAttachmentPreview target={target} onClose={vi.fn()} />)
    rerender(<TaskAttachmentPreview target={target} onClose={vi.fn()} />)
    expect(readerSpy).toHaveBeenCalledOnce()
  })
})
