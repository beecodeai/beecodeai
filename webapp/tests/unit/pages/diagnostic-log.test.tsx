import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  host: true,
  getSummary: vi.fn(),
  buildClientSegment: vi.fn(),
  buildExcerpt: vi.fn(),
  saveLocalText: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  readLogs: vi.fn(),
  readLogPreview: vi.fn(),
  exportLogArchive: vi.fn(),
  copy: vi.fn(),
}))

vi.mock('@/services/diagnostic-log', async () => {
  const actual = await vi.importActual<typeof import('@/services/diagnostic-log')>(
    '@/services/diagnostic-log',
  )
  return {
    ...actual,
    getSummary: mocks.getSummary,
    buildClientSegment: mocks.buildClientSegment,
    buildExcerpt: mocks.buildExcerpt,
  }
})
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => mocks.host,
  localRuntime: {
    readLogs: mocks.readLogs,
    readLogPreview: mocks.readLogPreview,
    exportLogArchive: mocks.exportLogArchive,
  },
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
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: mocks.toastSuccess } }))

import {
  DiagnosticLogPage,
  diagnosticExportFilename,
  formatDiagnosticRange,
} from '@/pages/diagnostic-log'
import { formatDiagnosticBytes } from '@/services/diagnostic-log'

const SUMMARY = {
  oldest: '2026-10-04T08:00:00.000Z',
  newest: '2026-10-04T08:05:00.000Z',
  bytes: 1536,
  capBytes: 10 * 1024 * 1024,
  available: true,
}

const CLIENT = {
  key: 'client',
  title: '客户端日志',
  bytes: 1536,
  shownBytes: 1536,
  truncated: false,
  missing: false,
  text: 'client text',
}

const SERVER = {
  key: 'server',
  title: 'Server 日志',
  bytes: 2048,
  truncated: false,
  missing: false,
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
  mocks.host = true
  mocks.getSummary.mockResolvedValue(SUMMARY)
  mocks.buildClientSegment.mockResolvedValue(CLIENT)
  mocks.buildExcerpt.mockReturnValue({ text: 'excerpt', bytes: 7 })
  mocks.saveLocalText.mockResolvedValue('beecodeai-diagnostics-x.txt')
  mocks.readLogs.mockResolvedValue({ segments: [SERVER] })
  mocks.readLogPreview.mockResolvedValue({
    segments: [{ ...SERVER, shownBytes: 100, omitted: false, text: 'server line' }],
  })
  mocks.exportLogArchive.mockResolvedValue({
    status: 'saved',
    uri: 'content://downloads/x.zip',
    filename: 'x.zip',
    bytes: 2048,
    format: 'zip',
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('formatDiagnosticRange', () => {
  it('同日只显示一次日期', () => {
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
  it('按量级切换单位，整数不带 .0', () => {
    expect(formatDiagnosticBytes(512)).toBe('512 B')
    expect(formatDiagnosticBytes(1536)).toBe('1.5 KB')
    expect(formatDiagnosticBytes(2 * 1024 * 1024)).toBe('2 MB')
    expect(formatDiagnosticBytes(166 * 1024)).toBe('166 KB')
  })
})

describe('diagnosticExportFilename', () => {
  it('生成可读且带时间戳的文件名', () => {
    expect(diagnosticExportFilename(new Date('2026-10-04T08:18:01.000Z'))).toBe(
      'beecodeai-diagnostics-2026-10-04T08-18-01-000Z.txt',
    )
  })
})

describe('DiagnosticLogPage', () => {
  it('时间范围覆盖本机段的首尾行，不只客户端', async () => {
    mocks.getSummary.mockResolvedValue({
      ...SUMMARY,
      oldest: '2026-10-04T08:00:00',
      newest: '2026-10-04T08:05:00',
    })
    mocks.readLogs.mockResolvedValue({
      segments: [
        { ...SERVER, oldest: '2026-10-04T09:30:00', newest: '2026-10-04T09:40:00' },
        { ...SERVER, key: 'pg', title: '数据库日志', oldest: null, newest: null },
      ],
    })
    renderPage()
    expect(await screen.findByText('10-04 08:00 ~ 09:40')).toBeInTheDocument()
  })

  it('主机版：客户端 + 本机服务合计，说明用本机文案', async () => {
    renderPage()
    expect(await screen.findByText('3.5 KB')).toBeInTheDocument()
    expect(screen.getByText('日志只保存在本机，导出后可发给开发者排查问题。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '预览' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '导出日志' })).toBeEnabled()
  })

  it('Web：只有客户端段，说明用本次运行文案', async () => {
    mocks.host = false
    mocks.getSummary.mockResolvedValue({ ...SUMMARY, bytes: 128 })
    renderPage()
    expect(await screen.findByText('128 B')).toBeInTheDocument()
    expect(
      screen.getByText('日志只在本次运行期间保留，导出后可发给开发者排查问题。'),
    ).toBeInTheDocument()
    expect(mocks.readLogs).not.toHaveBeenCalled()
  })

  it('没有日志也显示 0 B，两个动作仍可用', async () => {
    mocks.getSummary.mockResolvedValue({ ...SUMMARY, bytes: 0, oldest: null, newest: null })
    mocks.readLogs.mockResolvedValue({ segments: [] })
    renderPage()
    expect(await screen.findByText('0 B')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '预览' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '导出日志' })).toBeEnabled()
  })

  it('读不到某段不影响页面：大小按能读到的算', async () => {
    mocks.readLogs.mockResolvedValue({
      segments: [SERVER, { ...SERVER, key: 'pg', title: '数据库日志', error: 'Permission denied' }],
    })
    renderPage()
    expect(await screen.findByText('3.5 KB')).toBeInTheDocument()
    expect(screen.queryByText(/读取失败/)).not.toBeInTheDocument()
  })

  it('导出：客户端元信息与错误一起传给原生', async () => {
    mocks.buildClientSegment.mockResolvedValue({ ...CLIENT, error: 'app.1.log：permission denied' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '导出日志' }))
    await waitFor(() =>
      expect(mocks.exportLogArchive).toHaveBeenCalledWith({
        clientText: 'client text',
        clientBytes: 1536,
        clientShownBytes: 1536,
        clientTruncated: false,
        clientError: 'app.1.log：permission denied',
      }),
    )
    expect(mocks.toastSuccess).toHaveBeenCalledWith('已导出诊断日志', {
      description: 'x.zip · 已保存到「下载」',
    })
  })

  it('Web：导出 txt，不打 zip', async () => {
    mocks.host = false
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '导出日志' }))
    await waitFor(() =>
      expect(mocks.saveLocalText).toHaveBeenCalledWith(
        'client text',
        expect.stringMatching(/^beecodeai-diagnostics-.*\.txt$/),
      ),
    )
    expect(mocks.exportLogArchive).not.toHaveBeenCalled()
  })

  it('预览：客户端 + 本机服务段一起进节选，复制按实际字节提示', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '预览' }))
    await waitFor(() => expect(mocks.buildExcerpt).toHaveBeenCalledTimes(1))
    expect(mocks.buildExcerpt.mock.calls[0][0]).toHaveLength(2)
    expect(await screen.findByText('excerpt')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '复制全文' }))
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith('excerpt'))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('已复制 7 B'))
  })

  it('预览读不到本机段：仍带客户端段，失败原因进段内', async () => {
    mocks.readLogPreview.mockRejectedValue(new Error('plugin unavailable'))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '预览' }))
    await waitFor(() => expect(mocks.buildExcerpt).toHaveBeenCalledTimes(1))
    const segments = mocks.buildExcerpt.mock.calls[0][0]
    expect(segments).toHaveLength(2)
    expect(segments[1].error).toBe('plugin unavailable')
    expect(segments[1].text).toBe('')
  })

  it('导出失败：toast 报错，按钮恢复可用', async () => {
    mocks.exportLogArchive.mockRejectedValue(new Error('disk full'))
    renderPage()
    const button = await screen.findByRole('button', { name: '导出日志' })
    fireEvent.click(button)
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('导出失败', { description: 'disk full' }),
    )
    expect(button).toBeEnabled()
  })
})
