/**
 * 大文件上传卡 / 抽屉的轻量渲染测试：状态、文案、按钮集合。
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LargeFileUploadCard } from '@/components/tasks/large-file-upload-card.js'
import {
  LargeFileUploadConfirmSheet,
  LargeFileUploadSheet,
} from '@/components/tasks/large-file-upload-sheet.js'
import type { LargeFileUploadJob } from '@/services/large-file-upload-store.js'

const GiB = 1024 * 1024 * 1024

function job(patch: Partial<LargeFileUploadJob> = {}): LargeFileUploadJob {
  return {
    id: 'job-1',
    taskId: 1,
    file: new File(['x'], 'db-backup-2026-11-26.tar.gz'),
    filename: 'db-backup-2026-11-26.tar.gz',
    size: GiB,
    offset: 640 * 1024 * 1024,
    status: 'uploading',
    ...patch,
  }
}

describe('LargeFileUploadCard', () => {
  it('上传中显示环形进度 + 百分比，点击打开抽屉', () => {
    const onOpen = vi.fn()
    render(<LargeFileUploadCard job={job()} onOpen={onOpen} />)

    expect(screen.getByText('62%')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /查看上传/ }))
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it('等待中 / 重试中 / 已暂停 / 失败用文字而不是百分比', () => {
    const { rerender } = render(
      <LargeFileUploadCard job={job({ status: 'queued' })} onOpen={vi.fn()} />,
    )
    expect(screen.getByText('等待中')).toBeInTheDocument()

    rerender(<LargeFileUploadCard job={job({ status: 'retrying' })} onOpen={vi.fn()} />)
    expect(screen.getByText('重试中')).toBeInTheDocument()

    rerender(<LargeFileUploadCard job={job({ status: 'paused' })} onOpen={vi.fn()} />)
    expect(screen.getByText('已暂停')).toBeInTheDocument()

    rerender(<LargeFileUploadCard job={job({ status: 'failed' })} onOpen={vi.fn()} />)
    expect(screen.getByText('失败')).toBeInTheDocument()
  })
})

describe('LargeFileUploadSheet', () => {
  function renderSheet(patched: Partial<LargeFileUploadJob>, handlers = {}) {
    const props = {
      onClose: vi.fn(),
      onCancel: vi.fn(),
      onResume: vi.fn(),
      onRetry: vi.fn(),
      ...handlers,
    }
    render(<LargeFileUploadSheet open job={job(patched)} {...props} />)
    return props
  }

  it('上传中只有取消上传，进度用 GB / 全角括号', () => {
    renderSheet({})
    expect(screen.getByText('上传大文件')).toBeInTheDocument()
    expect(screen.getByText('db-backup-2026-11-26.tar.gz')).toBeInTheDocument()
    expect(screen.getByText('已传 640.0 MiB / 1.0 GiB（62%）')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消上传' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '继续上传' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试上传' })).not.toBeInTheDocument()
  })

  it('排队只有取消上传，说明前一个文件传完后开始', () => {
    renderSheet({ status: 'queued' })
    expect(screen.getByText('前一个文件传完后开始')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消上传' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '继续上传' })).not.toBeInTheDocument()
  })

  it('已暂停给继续上传 + 取消上传', () => {
    const props = renderSheet({ status: 'paused' })
    expect(screen.getByText('多次重试失败，已暂停')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '继续上传' }))
    expect(props.onResume).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '取消上传' }))
    expect(props.onCancel).toHaveBeenCalledOnce()
  })

  it('失败显示原因并给重试上传 + 取消上传', () => {
    const props = renderSheet({
      status: 'failed',
      error: { code: 'StorageWriteFailed', cause: 'EIO' },
    })
    expect(screen.getByText('上传失败：保存到电脑失败（EIO）')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试上传' }))
    expect(props.onRetry).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: '取消上传' })).toBeInTheDocument()
  })

  it('源文件不可读时不给重试，提示重新分享', () => {
    renderSheet({ status: 'failed', error: { code: 'SourceGone' } })
    expect(screen.getByText('上传失败：源文件已不可读，请重新分享')).toBeInTheDocument()
    expect(
      screen.getByText('重新分享这个文件会重新读取一次；已写入电脑的部分会保留。'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试上传' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消上传' })).toBeInTheDocument()
  })

  it('可恢复读失败仍给重试', () => {
    const props = renderSheet({ status: 'failed', error: { code: 'SourceReadFailed' } })
    expect(screen.getByText('上传失败：读取分享的文件失败，可以重试')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试上传' }))
    expect(props.onRetry).toHaveBeenCalledOnce()
  })

  it('关抽屉只关界面，不触发取消', () => {
    const props = renderSheet({})
    // 遮罩 / 返回键走 onOpenChange(false)；这里直接调用 Drawer 的关闭等价路径不可见，
    // 通过 Esc 触发，断言只调用 onClose。
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(props.onClose).toHaveBeenCalled()
    expect(props.onCancel).not.toHaveBeenCalled()
  })
})

describe('LargeFileUploadConfirmSheet', () => {
  it('列出文件与总大小，上传 / 取消各一个按钮', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const files = [
      new File([new Uint8Array(4)], 'db-backup.tar.gz'),
      new File([new Uint8Array(4)], 'orders.xlsx'),
    ]
    Object.defineProperty(files[0], 'size', { value: GiB })
    Object.defineProperty(files[1], 'size', { value: 512 * 1024 * 1024 })

    render(
      <LargeFileUploadConfirmSheet open files={files} onCancel={onCancel} onConfirm={onConfirm} />,
    )

    expect(screen.getByText('上传大文件')).toBeInTheDocument()
    expect(screen.getByText('已选 2 个 · 共 1.5 GiB')).toBeInTheDocument()
    expect(screen.getByText('db-backup.tar.gz')).toBeInTheDocument()
    expect(screen.getByText('orders.xlsx')).toBeInTheDocument()
    expect(screen.getByText('1.0 GiB')).toBeInTheDocument()
    expect(screen.getByText('512.0 MiB')).toBeInTheDocument()
    expect(
      screen.getByText('文件保存在运行任务的电脑上，任务关闭后不可用；上传完成后加入输入框。'),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '上传' }))
    expect(onConfirm).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledOnce()
  })
})
