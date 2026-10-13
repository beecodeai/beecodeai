import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ExportPdfDialog, formatBytes } from '@/components/attachment-preview/export-pdf-dialog'

const noop = { onClose: vi.fn(), onOpen: vi.fn(), onShare: vi.fn(), onRetry: vi.fn() }

describe('ExportPdfDialog', () => {
  it('导出中显示文件名', () => {
    render(<ExportPdfDialog state={{ status: 'exporting', filename: 'a.pdf' }} {...noop} />)
    expect(screen.getByText('正在生成 PDF…')).toBeInTheDocument()
    expect(screen.getByText('a.pdf')).toBeInTheDocument()
  })

  it('完成态显示文件名/大小/页数/位置与打开/分享/关闭', () => {
    render(
      <ExportPdfDialog
        state={{
          status: 'done',
          filename: 'a.pdf',
          sizeBytes: 2048,
          pages: 3,
          location: '「下载」',
          truncated: false,
          uri: 'content://x',
          failedImages: 0,
          webPrinted: false,
        }}
        {...noop}
      />,
    )
    expect(screen.getByText('a.pdf')).toBeInTheDocument()
    expect(screen.getByText('2.0 KB · 3 页')).toBeInTheDocument()
    expect(screen.getByText('已保存到「下载」')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '分享' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('Web 打印完成态只引导另存为，无打开/分享', () => {
    render(
      <ExportPdfDialog
        state={{
          status: 'done',
          filename: 'a.pdf',
          sizeBytes: 0,
          location: '',
          truncated: false,
          failedImages: 0,
          webPrinted: true,
        }}
        {...noop}
      />,
    )
    expect(screen.getByText('请选择“另存为 PDF”保存')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '打开' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '分享' })).not.toBeInTheDocument()
  })

  it('失败态显示错误与重试/关闭', () => {
    render(<ExportPdfDialog state={{ status: 'error', message: 'boom' }} {...noop} />)
    expect(screen.getByText('boom')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('失败态显示可发给开发者的错误详情', () => {
    render(
      <ExportPdfDialog
        state={{ status: 'error', message: '生成过程出错了', detail: 'Error: boom\n  at x' }}
        {...noop}
      />,
    )
    expect(screen.getByText('查看错误详情（可截图发给开发者）')).toBeInTheDocument()
    expect(screen.getByText(/Error: boom/)).toBeInTheDocument()
  })

  it('formatBytes', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
