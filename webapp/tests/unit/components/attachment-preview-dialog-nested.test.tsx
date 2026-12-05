import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/components/attachment-preview/attachment-preview-content', () => ({
  AttachmentPreviewContent: ({
    onPreviewRequest,
  }: {
    onPreviewRequest?: (target: {
      kind: 'text'
      attachmentSrc: string
      filename: string
      typeFilename: string
    }) => void
  }) => (
    <button
      type="button"
      onClick={() =>
        onPreviewRequest?.({
          kind: 'text',
          attachmentSrc: 'mention://attachment/9.md',
          filename: '正文里的附件.md',
          typeFilename: '9.md',
        })
      }
    >
      正文里的附件
    </button>
  ),
}))

import { AttachmentPreviewDialog } from '@/components/attachment-preview/attachment-preview-dialog'

const target = {
  kind: 'text' as const,
  attachmentSrc: 'mention://attachment/1.md',
  filename: '需求说明.md',
  typeFilename: '1.md',
}

describe('AttachmentPreviewDialog：下一层回调', () => {
  it('把 onPreviewRequest 透传给预览内容（正文里的附件可以继续开）', () => {
    const onPreviewRequest = vi.fn()
    render(
      <AttachmentPreviewDialog
        target={target}
        onClose={vi.fn()}
        onPreviewRequest={onPreviewRequest}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '正文里的附件' }))
    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'text',
      attachmentSrc: 'mention://attachment/9.md',
      filename: '正文里的附件.md',
      typeFilename: '9.md',
    })
  })
})
