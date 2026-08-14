import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'
import { MarkdownContent } from '@/components/markdown/markdown-content'

vi.mock('@/components/attachment-preview/download-preview-file', () => ({
  downloadPreviewFile: vi.fn(),
}))
vi.mock('@/utils/open-link', () => ({ openAttachment: vi.fn() }))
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
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ attachment: { read } }),
}))

function downloaded(content: string, sizeBytes = new Blob([content]).size) {
  return {
    blob: new Blob([content], { type: 'text/plain' }),
    filename: 'test.txt',
    mediaType: 'text/plain',
    sizeBytes,
  }
}

describe('MarkdownContent central Attachment links', () => {
  beforeEach(() => {
    read.mockReset().mockResolvedValue(downloaded('image'))
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:inline-image')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  })

  it('uses no browser GET URL and emits Task-bound preview/download actions', async () => {
    const onPreviewRequest = vi.fn()
    const onAttachmentClick = vi.fn()
    render(
      <MarkdownContent
        taskId="task-1"
        content="[报告.pdf](attachment://att-report) [笔记.txt](attachment://att-note.txt) ![图片.png](attachment://att-image)"
        enableImagePreview
        onPreviewRequest={onPreviewRequest}
        onAttachmentClick={onAttachmentClick}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '报告.pdf' }))
    expect(onAttachmentClick).toHaveBeenCalledWith('task-1', 'attachment://att-report', '报告.pdf')
    fireEvent.click(screen.getByRole('button', { name: '笔记.txt' }))
    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'text',
      taskId: 'task-1',
      filename: '笔记.txt',
      typeFilename: '笔记.txt',
      attachmentSrc: 'attachment://att-note.txt',
    })
    expect(await screen.findByAltText('图片.png')).toHaveAttribute('src', 'blob:inline-image')
    expect(read).toHaveBeenCalledWith('task-1', 'attachment://att-image', expect.any(AbortSignal))
    expect(document.querySelector('a[href*="attachment/download"]')).toBeNull()
  })

  it('renders a deterministic no-request state without Task context', () => {
    render(<MarkdownContent content="[报告.pdf](attachment://att-report)" />)
    expect(screen.getByText('报告.pdf')).toHaveAttribute('title', '缺少 Task 上下文，无法读取附件')
    expect(read).not.toHaveBeenCalled()
  })
})

describe('TextAttachmentPreviewContent central actions', () => {
  const target = {
    kind: 'text' as const,
    taskId: 'task-1',
    filename: 'test.txt',
    typeFilename: 'test.txt',
    attachmentSrc: 'attachment://att-note.txt',
  }

  beforeEach(() => {
    read.mockReset().mockResolvedValue(downloaded('hello'))
    vi.mocked(downloadPreviewFile).mockReset().mockResolvedValue(undefined)
    mockCopy.mockClear()
    mockRenderMermaid.mockReset().mockResolvedValue('<svg></svg>')
  })

  it('reads text by Task/ref and downloads without browser-open or transport-link actions', async () => {
    render(<TextAttachmentPreviewContent target={target} onClose={vi.fn()} />)
    expect(await screen.findByText('hello')).toBeInTheDocument()
    expect(read).toHaveBeenCalledWith('task-1', target.attachmentSrc, expect.any(AbortSignal))
    fireEvent.click(screen.getByLabelText('更多操作'))
    expect(screen.queryByText('用浏览器打开')).not.toBeInTheDocument()
    expect(screen.queryByText('复制链接')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('下载文件'))
    expect(downloadPreviewFile).toHaveBeenCalledWith('task-1', target.attachmentSrc, 'test.txt')
  })

  it('copies only the canonical Markdown reference', async () => {
    render(<TextAttachmentPreviewContent target={target} onClose={vi.fn()} />)
    await screen.findByText('hello')
    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(screen.getByText('复制引用'))
    expect(mockCopy).toHaveBeenCalledWith('[test.txt](attachment://att-note.txt)')
  })

  it('renders Markdown from validated Attachment bytes with the same Task context', async () => {
    read.mockResolvedValue(downloaded('# Preview'))
    render(
      <TextAttachmentPreviewContent
        target={{ ...target, filename: 'README.md', typeFilename: 'README.md' }}
        onClose={vi.fn()}
      />,
    )
    expect(await screen.findByRole('heading', { name: 'Preview' })).toBeInTheDocument()
  })
})
