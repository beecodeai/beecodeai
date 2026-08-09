import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskAttachmentPreview } from '@/components/attachment-preview/task-attachment-preview'

vi.mock('@/lib/shiki', () => ({
  getHighlighter: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
}))
vi.mock('@/utils/open-link', () => ({
  openAttachment: vi.fn(),
  openLinkInBrowser: vi.fn(),
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

describe('TaskAttachmentPreview', () => {
  beforeEach(() => {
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
})
