import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { TaskAttachmentPreview } from '@/components/attachment-preview/task-attachment-preview'

vi.mock('@/components/attachment-preview/download-preview-file', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/attachment-preview/download-preview-file')>()
  return { ...actual, downloadPreviewFile: vi.fn() }
})
vi.mock('@/lib/shiki', () => ({
  getHighlighter: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
  resolveLang: (lang: string) => lang,
}))
vi.mock('@/utils/open-link', () => ({ openAttachment: vi.fn() }))

const read = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ attachment: { read } }),
}))

function result(content: string, sizeBytes = new Blob([content]).size) {
  return {
    blob: new Blob([content], { type: 'text/plain' }),
    filename: 'note.txt',
    mediaType: 'text/plain',
    sizeBytes,
  }
}

const textTarget = {
  kind: 'text' as const,
  taskId: 'task-1',
  attachmentSrc: 'attachment://att-note',
  filename: 'note.txt',
  typeFilename: 'note.txt',
}

describe('TaskAttachmentPreview', () => {
  beforeEach(() => {
    read.mockReset().mockResolvedValue(result('hello preview'))
    vi.mocked(downloadPreviewFile).mockReset().mockResolvedValue(undefined)
  })

  it('renders validated text bytes inside the task region', async () => {
    render(<TaskAttachmentPreview target={textTarget} onClose={vi.fn()} />)
    expect(await screen.findByText('hello preview')).toBeInTheDocument()
    expect(screen.getByLabelText('附件预览')).toBeInTheDocument()
    expect(read).toHaveBeenCalledWith('task-1', 'attachment://att-note', expect.any(AbortSignal))
  })

  it('renders Markdown and switches to raw source', async () => {
    read.mockResolvedValue(result('# Preview title'))
    render(
      <TaskAttachmentPreview
        target={{ ...textTarget, filename: 'README.md', typeFilename: 'README.md' }}
        onClose={vi.fn()}
      />,
    )
    expect(await screen.findByRole('heading', { name: 'Preview title' })).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByRole('button', { name: '原文模式' }))
    expect(screen.getByText('# Preview title')).toBeInTheDocument()
  })

  it('downloads Task-bound text and image refs through the POST flow', async () => {
    const { rerender } = render(<TaskAttachmentPreview target={textTarget} onClose={vi.fn()} />)
    await screen.findByText('hello preview')
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('下载文件'))
    expect(downloadPreviewFile).toHaveBeenCalledWith('task-1', 'attachment://att-note', 'note.txt')

    rerender(
      <TaskAttachmentPreview
        target={{
          kind: 'image',
          taskId: 'task-1',
          attachmentSrc: 'attachment://att-photo',
          url: 'blob:photo',
          alt: 'photo.png',
        }}
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByRole('button', { name: '下载图片' }))
    expect(downloadPreviewFile).toHaveBeenCalledWith(
      'task-1',
      'attachment://att-photo',
      'photo.png',
    )
  })

  it('does not offer central download for non-Attachment images', () => {
    render(
      <TaskAttachmentPreview
        target={{ kind: 'image', url: 'data:image/png;base64,AAAA', alt: 'preview.png' }}
        onClose={vi.fn()}
      />,
    )
    expect(screen.queryByLabelText('更多操作')).not.toBeInTheDocument()
  })

  it('shows oversized validated text without creating a browser-open action', async () => {
    read.mockResolvedValue(result('', 2 * 1024 * 1024 + 1))
    render(<TaskAttachmentPreview target={textTarget} onClose={vi.fn()} />)
    expect(await screen.findByText('文件过大，无法在应用内预览')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '用浏览器打开' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '下载文件' })).toBeInTheDocument()
  })

  it('clears stale text while a replacement Task/ref is loading and does not reread stable input', async () => {
    let resolveSecond!: (value: ReturnType<typeof result>) => void
    read.mockResolvedValueOnce(result('first content')).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSecond = resolve
      }),
    )
    const { rerender } = render(<TaskAttachmentPreview target={textTarget} onClose={vi.fn()} />)
    expect(await screen.findByText('first content')).toBeInTheDocument()
    rerender(
      <TaskAttachmentPreview
        target={{ ...textTarget, attachmentSrc: 'attachment://att-second' }}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('加载中...')).toBeInTheDocument()
    expect(screen.queryByText('first content')).not.toBeInTheDocument()
    resolveSecond(result('second content'))
    expect(await screen.findByText('second content')).toBeInTheDocument()
    rerender(
      <TaskAttachmentPreview
        target={{ ...textTarget, attachmentSrc: 'attachment://att-second' }}
        onClose={vi.fn()}
      />,
    )
    expect(read).toHaveBeenCalledTimes(2)
  })
})
