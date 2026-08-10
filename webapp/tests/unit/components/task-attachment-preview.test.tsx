import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskAttachmentPreview } from '@/components/attachment-preview/task-attachment-preview'
import { enqueueDownload } from '@/plugins/file-download'
import { openAttachment, openLinkInBrowser } from '@/utils/open-link'

vi.mock('@/lib/shiki', () => ({
  getHighlighter: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
}))
vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))
vi.mock('@/utils/open-link', () => ({
  openAttachment: vi.fn(),
  openLinkInBrowser: vi.fn(),
}))
const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenAttachment = vi.mocked(openAttachment)
const mockOpenLinkInBrowser = vi.mocked(openLinkInBrowser)
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

describe('TaskAttachmentPreview', () => {
  beforeEach(() => {
    mockEnqueueDownload.mockReset()
    mockEnqueueDownload.mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockOpenAttachment.mockClear()
    mockOpenLinkInBrowser.mockClear()
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Length': '12' }),
      text: () => Promise.resolve('hello preview'),
    })
  })

  it('renders a text attachment inside the task region without a dialog portal', async () => {
    render(
      <div data-testid="region">
        <TaskAttachmentPreview
          target={{
            kind: 'text',
            attachmentSrc: 'attachment://20260809/note.txt',
            url: 'http://localhost/uploads/note.txt?name=note.txt',
            filename: 'note.txt',
            typeFilename: 'note.txt',
          }}
          onClose={vi.fn()}
        />
      </div>,
    )

    expect(await screen.findByText('hello preview')).toBeInTheDocument()
    expect(screen.getByText(/note\.txt/)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByLabelText('附件预览').parentElement).toHaveAttribute('data-testid', 'region')
    await waitFor(() => expect(screen.queryByText('加载中...')).not.toBeInTheDocument())
  })

  it('renders Markdown in reading mode and can switch to the raw source', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Length': '116901' }),
      text: () => Promise.resolve('# Preview title'),
    })

    render(
      <TaskAttachmentPreview
        target={{
          kind: 'text',
          attachmentSrc: 'attachment://20260809/readme.md',
          url: 'http://localhost/uploads/readme.md',
          filename: 'README.md',
          typeFilename: 'readme.md',
        }}
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByRole('heading', { name: 'Preview title' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '原文' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByRole('button', { name: '原文模式' }))
    expect(screen.getByText('# Preview title')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByRole('button', { name: '阅读模式' }))
    expect(screen.getByRole('heading', { name: 'Preview title' })).toBeInTheDocument()
  })

  it('keeps text attachment actions in the shared content renderer', async () => {
    render(
      <TaskAttachmentPreview
        target={{
          kind: 'text',
          attachmentSrc: 'attachment://20260809/note.txt',
          url: 'http://localhost/uploads/note.txt?name=note.txt',
          filename: 'note.txt',
          typeFilename: 'note.txt',
        }}
        onClose={vi.fn()}
      />,
    )
    await screen.findByText('hello preview')

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('下载文件'))

    expect(mockEnqueueDownload).toHaveBeenCalledWith({
      url: 'http://localhost/uploads/note.txt?name=note.txt&download=1',
      filename: 'note.txt',
    })
  })

  it('uses the shared X toolbar and downloads HTTP images from the actions menu', async () => {
    const onClose = vi.fn()
    render(
      <TaskAttachmentPreview
        target={{
          kind: 'image',
          url: 'http://localhost/uploads/photo.png',
          alt: 'photo.png',
        }}
        onClose={onClose}
      />,
    )

    expect(screen.getByText('photo.png')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))
    expect(onClose).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByRole('button', { name: '下载图片' }))
    expect(mockEnqueueDownload).toHaveBeenCalledWith({
      url: 'http://localhost/uploads/photo.png?download=1',
      filename: 'photo.png',
    })
  })

  it('does not offer a native download action for data URL images', () => {
    render(
      <TaskAttachmentPreview
        target={{ kind: 'image', url: 'data:image/png;base64,AAAA', alt: 'preview.png' }}
        onClose={vi.fn()}
      />,
    )

    expect(screen.queryByLabelText('更多操作')).not.toBeInTheDocument()
  })

  it('keeps an oversized text attachment inline and explains the 2 MiB boundary', async () => {
    const onClose = vi.fn()
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Length': String(2 * 1024 * 1024 + 1) }),
    })

    render(
      <TaskAttachmentPreview
        target={{
          kind: 'text',
          attachmentSrc: 'attachment://20260809/large.txt',
          url: 'http://localhost/uploads/large.txt',
          filename: 'large.txt',
          typeFilename: 'large.txt',
        }}
        onClose={onClose}
      />,
    )

    expect(await screen.findByText('文件过大，无法在应用内预览')).toBeInTheDocument()
    expect(screen.getByText('应用内预览支持最大 2 MiB 的文本文件')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(mockOpenAttachment).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '用浏览器打开' }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(mockOpenLinkInBrowser).toHaveBeenCalledWith('http://localhost/uploads/large.txt')
  })

  it('clears stale text while a replacement target is loading', async () => {
    let resolveSecond: ((value: unknown) => void) | undefined
    const secondResponse = new Promise((resolve) => {
      resolveSecond = resolve
    })
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('first content'),
      })
      .mockReturnValueOnce(secondResponse)
    const onClose = vi.fn()
    const { rerender } = render(
      <TaskAttachmentPreview
        target={{
          kind: 'text',
          attachmentSrc: 'attachment://20260809/first.txt',
          url: 'http://localhost/uploads/first.txt',
          filename: 'first.txt',
          typeFilename: 'first.txt',
        }}
        onClose={onClose}
      />,
    )
    expect(await screen.findByText('first content')).toBeInTheDocument()

    rerender(
      <TaskAttachmentPreview
        target={{
          kind: 'text',
          attachmentSrc: 'attachment://20260809/second.txt',
          url: 'http://localhost/uploads/second.txt',
          filename: 'second.txt',
          typeFilename: 'second.txt',
        }}
        onClose={onClose}
      />,
    )

    expect(screen.getByText('加载中...')).toBeInTheDocument()
    expect(screen.queryByText('first content')).not.toBeInTheDocument()
    resolveSecond?.({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () => Promise.resolve('second content'),
    })
    expect(await screen.findByText('second content')).toBeInTheDocument()
  })

  it('does not refetch the same target when its host rerenders', async () => {
    const target = {
      kind: 'text' as const,
      attachmentSrc: 'attachment://20260809/stable.txt',
      url: 'http://localhost/uploads/stable.txt',
      filename: 'stable.txt',
      typeFilename: 'stable.txt',
    }
    const { rerender } = render(<TaskAttachmentPreview target={target} onClose={vi.fn()} />)
    await screen.findByText('hello preview')

    rerender(<TaskAttachmentPreview target={target} onClose={vi.fn()} />)

    expect(globalThis.fetch).toHaveBeenCalledOnce()
  })
})
