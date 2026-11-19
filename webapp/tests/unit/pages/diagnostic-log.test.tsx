import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  native: true,
  getSummary: vi.fn(),
  exportText: vi.fn(),
  saveLocalText: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  buildDiagnosticExcerpt: vi.fn(),
  appendHostSection: vi.fn(),
  readLog: vi.fn(),
  copy: vi.fn(),
}))

vi.mock('@/services/diagnostic-log', () => ({
  getSummary: mocks.getSummary,
  exportText: mocks.exportText,
  buildDiagnosticExcerpt: mocks.buildDiagnosticExcerpt,
  appendHostSection: mocks.appendHostSection,
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => mocks.native,
  localRuntime: { readLog: mocks.readLog },
}))
vi.mock('@/hooks/use-clipboard', async () => {
  const { useCallback, useState } = await import('react')
  return {
    useClipboard: () => {
      const [copied, setCopied] = useState(false)
      const copy = useCallback(async (text: string) => {
        mocks.copy(text)
        setCopied(true)
      }, [])
      return { copy, copied }
    },
  }
})
vi.mock('@/plugins/file-download', () => ({
  saveLocalText: mocks.saveLocalText,
  localBinaryLocationLabel: () => '「下载」',
}))
vi.mock('@/utils/platform', () => ({ isCapacitor: () => mocks.native }))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: mocks.toastSuccess } }))

import {
  DiagnosticLogPage,
  diagnosticExportFilename,
  formatDiagnosticBytes,
  formatDiagnosticRange,
} from '@/pages/diagnostic-log'

const SUMMARY = {
  count: 2,
  oldest: '2026-10-04T08:00:00.000Z',
  newest: '2026-10-04T08:05:00.000Z',
  bytes: 1536,
  capBytes: 10 * 1024 * 1024,
  available: true,
}

function renderPage() {
  return render(
    <MemoryRouter>
      <DiagnosticLogPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.native = true
  mocks.getSummary.mockResolvedValue(SUMMARY)
  mocks.exportText.mockResolvedValue('===== header =====\nlog line\n')
  mocks.saveLocalText.mockResolvedValue('beecodeai-diagnostics-x.txt')
  mocks.buildDiagnosticExcerpt.mockReturnValue({ text: 'excerpt', bytes: 7 })
  mocks.appendHostSection.mockImplementation(
    (base: string, host: { status: string; text?: string }) =>
      host?.status === 'included' && host.text ? base + host.text : base,
  )
  mocks.readLog.mockResolvedValue({ text: '', truncated: false })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('formatDiagnosticRange', () => {
  it('同日只显示一次日期', () => {
    // 无时区后缀的 ISO 按本地时间解析，避免测试依赖运行环境时区。
    expect(formatDiagnosticRange('2026-10-04T08:00:00', '2026-10-04T09:30:00')).toMatch(
      /^\d{2}-\d{2} \d{2}:\d{2} ~ \d{2}:\d{2}$/,
    )
  })

  it('跨天两端都带日期', () => {
    expect(formatDiagnosticRange('2026-10-04T23:00:00', '2026-10-05T01:00:00')).toMatch(
      /^\d{2}-\d{2} \d{2}:\d{2} ~ \d{2}-\d{2} \d{2}:\d{2}$/,
    )
  })

  it('无数据时显示破折号', () => {
    expect(formatDiagnosticRange(null, null)).toBe('—')
  })
})

describe('formatDiagnosticBytes', () => {
  it('按量级切换单位', () => {
    expect(formatDiagnosticBytes(512)).toBe('512 B')
    expect(formatDiagnosticBytes(1536)).toBe('1.5 KB')
    expect(formatDiagnosticBytes(2 * 1024 * 1024)).toBe('2.0 MB')
  })
})

describe('diagnosticExportFilename', () => {
  it('生成可读且带时间戳的 .log 文件名', () => {
    expect(diagnosticExportFilename(new Date('2026-10-04T08:18:01.000Z'))).toBe(
      'beecodeai-diagnostics-2026-10-04T08-18-01-000Z.txt',
    )
  })
})

describe('DiagnosticLogPage', () => {
  it('native：显示条数、时间范围、大小与说明', async () => {
    renderPage()
    expect(await screen.findByText('2 条')).toBeInTheDocument()
    expect(screen.getByText('1.5 KB / 10 MB')).toBeInTheDocument()
    expect(screen.getByText(/日志只保存在本机/)).toBeInTheDocument()
    expect(screen.queryByText('仅本次运行，上限 2 MB')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导出日志' })).toBeEnabled()
  })

  it('空态：导出按钮置灰', async () => {
    mocks.getSummary.mockResolvedValue({ ...SUMMARY, count: 0, oldest: null, newest: null })
    renderPage()
    expect(await screen.findByText('0 条')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导出日志' })).toBeDisabled()
  })

  it('web/桌面：显示真实内存大小与中性说明', async () => {
    mocks.native = false
    mocks.getSummary.mockResolvedValue({ ...SUMMARY, bytes: 128 })
    renderPage()
    expect(await screen.findByText('2 条')).toBeInTheDocument()
    expect(screen.getByText('128 B / 2 MB')).toBeInTheDocument()
    expect(screen.getByText('仅保留本次运行日志，退出应用前请先导出。')).toBeInTheDocument()
    expect(screen.queryByText(/10 MB/)).not.toBeInTheDocument()
  })

  it('导出成功：调用 saveLocalText 并刷新汇总', async () => {
    renderPage()
    const button = await screen.findByRole('button', { name: '导出日志' })
    fireEvent.click(button)

    await waitFor(() => expect(mocks.saveLocalText).toHaveBeenCalledTimes(1))
    expect(mocks.saveLocalText).toHaveBeenCalledWith(
      expect.stringContaining('log line'),
      expect.stringMatching(/^beecodeai-diagnostics-.*\.txt$/),
    )
    await waitFor(() => expect(mocks.getSummary).toHaveBeenCalledTimes(2))
    expect(mocks.toastSuccess).toHaveBeenCalledWith('已导出诊断日志', {
      description: 'beecodeai-diagnostics-x.txt · 已保存到「下载」',
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('导出取消：不弹成功也不报错', async () => {
    mocks.saveLocalText.mockResolvedValue(null)
    renderPage()
    const button = await screen.findByRole('button', { name: '导出日志' })
    fireEvent.click(button)

    await waitFor(() => expect(mocks.saveLocalText).toHaveBeenCalledTimes(1))
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('预览：打开浮层展示节选，复制全文按实际字节提示', async () => {
    mocks.native = false
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '预览' }))
    await waitFor(() => expect(mocks.buildDiagnosticExcerpt).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('excerpt')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '复制全文' }))
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith('excerpt'))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('已复制 7 B'))
  })

  it('客户端 0 条但主机日志存在时仍可导出', async () => {
    mocks.native = true
    mocks.getSummary.mockResolvedValue({ ...SUMMARY, count: 0, oldest: null, newest: null })
    mocks.readLog.mockResolvedValue({ text: 'host-only-line\n', truncated: false })
    renderPage()

    const button = await screen.findByRole('button', { name: '导出日志' })
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    await waitFor(() => expect(mocks.saveLocalText).toHaveBeenCalledTimes(1))
    expect(mocks.saveLocalText.mock.calls[0][0]).toContain('host-only-line')
  })

  it('导出失败：toast 报错', async () => {
    mocks.saveLocalText.mockRejectedValue(new Error('disk full'))
    renderPage()
    const button = await screen.findByRole('button', { name: '导出日志' })
    fireEvent.click(button)

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('导出失败', { description: 'disk full' }),
    )
    expect(button).toBeEnabled()
  })
})
