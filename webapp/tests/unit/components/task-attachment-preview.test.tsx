import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskAttachmentPreview } from '@/components/attachment-preview/task-attachment-preview'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { enqueueDownload } from '@/plugins/file-download'
import { openLinkInBrowser } from '@/utils/open-link'

vi.mock('@/lib/shiki', () => ({
  getHighlighter: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
}))
vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))
vi.mock('@/utils/open-link', () => ({ openLinkInBrowser: vi.fn() }))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenLinkInBrowser = vi.mocked(openLinkInBrowser)
const createAccessUrl = vi.fn()
const mockFetch = vi.fn()
const headAccess = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: { createAccessUrl, readAccess: mockFetch, headAccess },
  }),
}))

const SERVER_URL =
  'https://server.test/api/attachment/20260815/4594e2bb-28a7-4a5d-a32c-172664141f04.bin'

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
    attachmentSrc: 'mention://attachment/20260815/4594e2bb-28a7-4a5d-a32c-172664141f04.bin',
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
    headAccess
      .mockReset()
      .mockResolvedValue(new Response(null, { headers: { 'content-type': 'text/plain' } }))
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockOpenLinkInBrowser.mockClear()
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
    headAccess.mockResolvedValue(
      new Response(null, { headers: { 'content-type': 'text/markdown; charset=utf-8' } }),
    )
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
          attachmentSrc: 'mention://attachment/20260815/5e878c50-7541-4f2a-a3a7-3643058acba6.bin',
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

    const imageUrl =
      'https://server.test/api/attachment/20260815/5a910a49-fe73-400f-ab03-8ad698a99726.bin'
    rerender(
      <TaskAttachmentPreview
        target={{
          kind: 'image',
          attachmentSrc: 'mention://attachment/20260815/5a910a49-fe73-400f-ab03-8ad698a99726.bin',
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
        url: 'https://server.test/api/attachment/20260815/5a910a49-fe73-400f-ab03-8ad698a99726.bin?name=photo.bin&download=1',
        filename: 'photo.bin',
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
      accessPath:
        'https://server.test/api/attachment/20260815/a6a4bd57-2c98-4a55-ab58-5fc4d9487cde.bin?name=large.txt',
    })
    headAccess.mockResolvedValue(
      new Response(null, {
        headers: {
          'content-length': String(2 * 1024 * 1024 + 1),
          'content-type': 'text/plain',
        },
      }),
    )
    const onClose = vi.fn()
    render(
      <TaskAttachmentPreview
        target={textTarget({
          attachmentSrc: 'mention://attachment/20260815/a6a4bd57-2c98-4a55-ab58-5fc4d9487cde.bin',
          filename: 'large.txt',
          typeFilename: 'large.txt',
        })}
        onClose={onClose}
      />,
    )

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(screen.queryByText('文件超过 2 MiB 文本预览上限')).not.toBeInTheDocument()
    expect(mockOpenLinkInBrowser).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('clears stale text while a replacement probed response is loading', async () => {
    let resolveSecond!: (value: Response) => void
    const second = new Promise<Response>((resolve) => {
      resolveSecond = resolve
    })
    const first = textTarget({
      attachmentSrc: 'mention://attachment/20260815/5292813b-6526-471d-a112-f0447e1b871d.bin',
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
          attachmentSrc: 'mention://attachment/20260815/e2e2544c-5610-46e0-afc8-e8c50f7f3e4b.bin',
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
