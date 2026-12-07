import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/ui/modal', () => ({
  Modal: ({
    open,
    title,
    description,
    children,
  }: {
    open?: boolean
    title?: React.ReactNode
    description?: React.ReactNode
    children?: React.ReactNode
  }) => (
    <div data-testid="upload-sheet" data-open={String(open)}>
      <div>{title}</div>
      {description ? <div>{description}</div> : null}
      <div>{children}</div>
    </div>
  ),
}))

import { ImageUploadSheet } from '@/components/tasks/image-upload-sheet.js'
import { InlineAttachmentUploadSheet } from '@/components/tasks/inline-attachment-upload-sheet.js'
import {
  LargeFileUploadConfirmSheet,
  LargeFileUploadSheet,
} from '@/components/tasks/large-file-upload-sheet.js'
import type { LargeFileUploadJob } from '@/services/large-file-upload-store.js'

function imageFile(name: string): File {
  return new File([new Uint8Array(1000)], name, { type: 'image/jpeg' })
}

function job(patch: Partial<LargeFileUploadJob> = {}): LargeFileUploadJob {
  return {
    id: 'job-1',
    taskId: 1,
    file: new File(['x'], 'db-backup.tar.gz'),
    filename: 'db-backup.tar.gz',
    size: 1024,
    offset: 512,
    status: 'uploading',
    ...patch,
  }
}

// 关闭瞬间上层会把待传数据清空；收起动画期间要沿用它，否则抽屉会带着空内容滑走。
describe('上传层关闭时保留最后的内容', () => {
  beforeEach(() => {
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn(() => 'blob:preview'),
      configurable: true,
    })
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true })
  })

  it('上传图片确认层', () => {
    const { rerender } = render(
      <ImageUploadSheet
        open
        files={[imageFile('a.jpg'), imageFile('b.jpg')]}
        onCancel={vi.fn()}
        onUpload={vi.fn()}
      />,
    )
    expect(screen.getByText('已选 2 张 · 共 2.0 KiB')).toBeInTheDocument()

    rerender(<ImageUploadSheet open={false} files={[]} onCancel={vi.fn()} onUpload={vi.fn()} />)
    expect(screen.getByTestId('upload-sheet')).toHaveAttribute('data-open', 'false')
    expect(screen.getByText('已选 2 张 · 共 2.0 KiB')).toBeInTheDocument()
  })

  it('大文件上传确认层', () => {
    const files = [new File(['x'], 'db-backup.tar.gz'), new File(['y'], 'orders.xlsx')]
    const { rerender } = render(
      <LargeFileUploadConfirmSheet open files={files} onCancel={vi.fn()} onConfirm={vi.fn()} />,
    )
    expect(screen.getByText('已选 2 个 · 共 2 B')).toBeInTheDocument()

    rerender(
      <LargeFileUploadConfirmSheet
        open={false}
        files={[]}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )
    expect(screen.getByTestId('upload-sheet')).toHaveAttribute('data-open', 'false')
    expect(screen.getByText('已选 2 个 · 共 2 B')).toBeInTheDocument()
    expect(screen.getByText('db-backup.tar.gz')).toBeInTheDocument()
  })

  it('内联附件上传详情层', () => {
    const onClose = vi.fn()
    const { rerender } = render(
      <InlineAttachmentUploadSheet groupKey="g" entryKey="k" nodeName="a.png" onClose={onClose} />,
    )
    expect(screen.getByText('a.png')).toBeInTheDocument()

    rerender(
      <InlineAttachmentUploadSheet
        groupKey="g"
        entryKey={null}
        nodeName={undefined}
        onClose={onClose}
      />,
    )
    expect(screen.getByTestId('upload-sheet')).toHaveAttribute('data-open', 'false')
    expect(screen.getByText('a.png')).toBeInTheDocument()
  })

  it('大文件上传进度层', () => {
    const props = {
      onClose: vi.fn(),
      onCancel: vi.fn(),
      onResume: vi.fn(),
      onRetry: vi.fn(),
    }
    const { rerender } = render(<LargeFileUploadSheet open job={job()} {...props} />)
    expect(screen.getByText('db-backup.tar.gz')).toBeInTheDocument()

    rerender(<LargeFileUploadSheet open={false} job={null} {...props} />)
    expect(screen.getByTestId('upload-sheet')).toHaveAttribute('data-open', 'false')
    expect(screen.getByText('db-backup.tar.gz')).toBeInTheDocument()
    expect(screen.getByText('已传 512 B / 1.0 KiB（50%）')).toBeInTheDocument()
  })
})
