import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskAttachmentPreview } from '@/components/attachment-preview/task-attachment-preview'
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

const read = vi.fn()
const downloadUrl = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      read,
      createAccessUrl: async (ref: string) => ({ accessPath: downloadUrl(ref) }),
    },
  }),
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenLinkInBrowser = vi.mocked(openLinkInBrowser)
const SERVER_URL =
  'https://server.test/api/attachment/20260815/4594e2bb-28a7-4a5d-a32c-172664141f04.bin'

function response(content: string, length = content.length): Response {
  return new Response(content, {
    headers: { 'Content-Length': String(length) },
  })
}

describe('TaskAttachmentPreview', () => {
  beforeEach(() => {
    read.mockReset().mockResolvedValue(response('hello preview'))
    downloadUrl
      .mockReset()
      .mockImplementation(
        (ref) => `https://server.test/api/attachment/${ref.slice('mention://attachment/'.length)}`,
      )
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockOpenLinkInBrowser.mockClear()
  })

  it('renders a canonical text attachment inside the task region', async () => {
    render(
      <div data-testid="region">
        <TaskAttachmentPreview
          target={{
            kind: 'text',
            attachmentSrc: 'mention://attachment/20260815/4594e2bb-28a7-4a5d-a32c-172664141f04.bin',
            filename: 'note.txt',
            typeFilename: 'note.txt',
          }}
          onClose={vi.fn()}
        />
      </div>,
    )

    expect(await screen.findByText('hello preview')).toBeInTheDocument()
    expect(read).toHaveBeenCalledWith(
      'mention://attachment/20260815/4594e2bb-28a7-4a5d-a32c-172664141f04.bin',
      expect.any(AbortSignal),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByLabelText('附件预览').parentElement).toHaveAttribute('data-testid', 'region')
  })

  it('renders Markdown in reading mode and switches to raw source', async () => {
    read.mockResolvedValue(response('# Preview title', 116901))
    render(
      <TaskAttachmentPreview
        target={{
          kind: 'text',
          attachmentSrc: 'mention://attachment/20260815/5e878c50-7541-4f2a-a3a7-3643058acba6.bin',
          filename: 'README.md',
          typeFilename: 'readme.md',
        }}
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByRole('heading', { name: 'Preview title' })).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByRole('button', { name: '原文模式' }))
    expect(screen.getByText('# Preview title')).toBeInTheDocument()
  })

  it('downloads text and image attachments only through SDK-derived Server URLs', async () => {
    const text = {
      kind: 'text' as const,
      attachmentSrc: 'mention://attachment/20260815/4594e2bb-28a7-4a5d-a32c-172664141f04.bin',
      filename: 'note.txt',
      typeFilename: 'note.txt',
    }
    const { rerender } = render(<TaskAttachmentPreview target={text} onClose={vi.fn()} />)
    await screen.findByText('hello preview')
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('下载文件'))
    expect(downloadUrl).toHaveBeenCalledWith(
      'mention://attachment/20260815/4594e2bb-28a7-4a5d-a32c-172664141f04.bin',
    )
    await waitFor(() =>
      expect(mockEnqueueDownload).toHaveBeenCalledWith({
        url: `${SERVER_URL}?name=note.txt&download=1`,
        filename: 'note.txt',
      }),
    )

    downloadUrl.mockReturnValue(
      'https://server.test/api/attachment/20260815/5a910a49-fe73-400f-ab03-8ad698a99726.bin',
    )
    rerender(
      <TaskAttachmentPreview
        target={{
          kind: 'image',
          attachmentSrc: 'mention://attachment/20260815/5a910a49-fe73-400f-ab03-8ad698a99726.bin',
          url: 'https://server.test/api/attachment/20260815/5a910a49-fe73-400f-ab03-8ad698a99726.bin',
          alt: 'photo.png',
        }}
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByRole('button', { name: '下载图片' }))
    expect(downloadUrl).toHaveBeenCalledWith(
      'mention://attachment/20260815/5a910a49-fe73-400f-ab03-8ad698a99726.bin',
    )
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

  it('keeps oversized errors inline and uses the shared menu for explicit open', async () => {
    read.mockResolvedValue({
      headers: new Headers({ 'Content-Length': String(2 * 1024 * 1024 + 1) }),
    })
    const onClose = vi.fn()
    render(
      <TaskAttachmentPreview
        target={{
          kind: 'text',
          attachmentSrc: 'mention://attachment/20260815/a6a4bd57-2c98-4a55-ab58-5fc4d9487cde.bin',
          filename: 'large.txt',
          typeFilename: 'large.txt',
        }}
        onClose={onClose}
      />,
    )

    expect(await screen.findByText('附件读取失败')).toBeInTheDocument()
    expect(screen.getByText('文件超过 2 MiB 文本预览上限')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('button', { name: '用浏览器打开' }))
    expect(onClose).toHaveBeenCalledOnce()
    await waitFor(() =>
      expect(mockOpenLinkInBrowser).toHaveBeenCalledWith(
        'https://server.test/api/attachment/20260815/a6a4bd57-2c98-4a55-ab58-5fc4d9487cde.bin?name=large.txt',
      ),
    )
  })

  it('clears stale text while a replacement canonical ref is loading', async () => {
    let resolveSecond!: (value: Response) => void
    read.mockResolvedValueOnce(response('first content')).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSecond = resolve
      }),
    )
    const first = {
      kind: 'text' as const,
      attachmentSrc: 'mention://attachment/20260815/5292813b-6526-471d-a112-f0447e1b871d.bin',
      filename: 'first.txt',
      typeFilename: 'first.txt',
    }
    const { rerender } = render(<TaskAttachmentPreview target={first} onClose={vi.fn()} />)
    expect(await screen.findByText('first content')).toBeInTheDocument()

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

  it('does not reread the same canonical ref when its host rerenders', async () => {
    const target = {
      kind: 'text' as const,
      attachmentSrc: 'mention://attachment/20260815/c34252fd-0398-44db-a9a6-48bcbffd5e53.bin',
      filename: 'stable.txt',
      typeFilename: 'stable.txt',
    }
    const { rerender } = render(<TaskAttachmentPreview target={target} onClose={vi.fn()} />)
    await screen.findByText('hello preview')
    rerender(<TaskAttachmentPreview target={target} onClose={vi.fn()} />)
    expect(read).toHaveBeenCalledOnce()
  })
})
