import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  host: true,
  desktop: false,
  readDesktopLogs: vi.fn(),
  readDesktopLogPreview: vi.fn(),
  exportDesktopLogArchive: vi.fn(),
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
vi.mock('@/services/desktop-diagnostic-log', () => ({
  hasDesktopLocalLogs: () => mocks.desktop,
  readDesktopLogs: mocks.readDesktopLogs,
  readDesktopLogPreview: mocks.readDesktopLogPreview,
  exportDesktopLogArchive: mocks.exportDesktopLogArchive,
}))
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
  mocks.desktop = false
  mocks.readDesktopLogs.mockResolvedValue({ segments: [], notes: [] })
  mocks.readDesktopLogPreview.mockResolvedValue({ segments: [], notes: [] })
  mocks.exportDesktopLogArchive.mockResolvedValue(null)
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

describe('DiagnosticLogPage 桌面', () => {
  const DESKTOP_SEGMENT = {
    key: 'file:daemon.log',
    title: '接入器日志 · daemon.log',
    bytes: 2048,
    truncated: false,
    missing: false,
    oldest: '2026-10-04T09:30:00',
    newest: '2026-10-04T09:40:00',
  }

  beforeEach(() => {
    mocks.host = false
    mocks.desktop = true
    mocks.readDesktopLogs.mockResolvedValue({ segments: [DESKTOP_SEGMENT], notes: [] })
    mocks.getSummary.mockResolvedValue({
      ...SUMMARY,
      oldest: '2026-10-04T08:00:00',
      newest: '2026-10-04T08:05:00',
      bytes: 1536,
    })
  })

  it('汇总合计客户端 + 桌面段，说明用桌面文案', async () => {
    renderPage()
    expect(await screen.findByText('3.5 KB')).toBeInTheDocument()
    expect(screen.getByText('10-04 08:00 ~ 09:40')).toBeInTheDocument()
    expect(
      screen.getByText('客户端日志只在本次运行期间保留；导出会带上这台电脑上的运行日志。'),
    ).toBeInTheDocument()
    expect(mocks.readLogs).not.toHaveBeenCalled()
  })

  it('预览：客户端 + 桌面段，omitted 原样传给节选，未包含写在末尾', async () => {
    mocks.readDesktopLogPreview.mockResolvedValue({
      segments: [
        {
          ...DESKTOP_SEGMENT,
          shownBytes: 100,
          omitted: true,
          text: 'daemon line',
        },
      ],
      notes: ['本机服务端 · 未安装'],
    })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '预览' }))
    await waitFor(() => expect(mocks.buildExcerpt).toHaveBeenCalledTimes(1))
    const segments = mocks.buildExcerpt.mock.calls[0][0]
    expect(segments).toHaveLength(2)
    expect(segments[1].omitted).toBe(true)
    expect(segments[1].text).toBe('daemon line')
    const pre = await screen.findByText(
      (_, element) =>
        element?.tagName === 'PRE' && element.textContent?.includes('未包含') === true,
    )
    expect(pre.textContent).toContain('本机服务端 · 未安装')
  })

  it('预览：客户端日志为空时正文留空，按「空」展示', async () => {
    mocks.buildClientSegment.mockResolvedValue({
      ...CLIENT,
      bytes: 0,
      shownBytes: 0,
      text: '===== 艺爪编程诊断日志 =====\nAPP buildId=x',
    })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '预览' }))
    await waitFor(() => expect(mocks.buildExcerpt).toHaveBeenCalledTimes(1))
    const segments = mocks.buildExcerpt.mock.calls[0][0]
    expect(segments[0].bytes).toBe(0)
    expect(segments[0].text).toBe('')
  })

  it('导出：客户端日志为空时仍把导出头交给桌面命令', async () => {
    const header = '===== 艺爪编程诊断日志 =====\nAPP buildId=x'
    mocks.buildClientSegment.mockResolvedValue({ ...CLIENT, bytes: 0, shownBytes: 0, text: header })
    mocks.exportDesktopLogArchive.mockResolvedValue({ filename: 'x.txt', path: '/tmp/x.txt' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '导出日志' }))
    await waitFor(() =>
      expect(mocks.exportDesktopLogArchive).toHaveBeenCalledWith({
        clientText: header,
        filename: expect.stringMatching(/^beecodeai-diagnostics-.*\.txt$/),
      }),
    )
  })

  it('导出：走桌面命令，成功 toast 文件名，取消不弹成功', async () => {
    mocks.exportDesktopLogArchive.mockResolvedValue({ filename: 'x.txt', path: '/tmp/x.txt' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: '导出日志' }))
    await waitFor(() =>
      expect(mocks.exportDesktopLogArchive).toHaveBeenCalledWith({
        clientText: 'client text',
        filename: expect.stringMatching(/^beecodeai-diagnostics-.*\.txt$/),
      }),
    )
    expect(mocks.toastSuccess).toHaveBeenCalledWith('已导出诊断日志', {
      description: 'x.txt · 已保存到「下载」',
    })

    mocks.toastSuccess.mockClear()
    mocks.exportDesktopLogArchive.mockResolvedValue(null)
    fireEvent.click(screen.getByRole('button', { name: '导出日志' }))
    await waitFor(() => expect(mocks.exportDesktopLogArchive).toHaveBeenCalledTimes(2))
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('命令整体失败：预览 / 导出 toast 原始错误，不打开弹层、不落盘', async () => {
    mocks.readDesktopLogs.mockRejectedValue(new Error('read failed'))
    mocks.readDesktopLogPreview.mockRejectedValue(new Error('preview failed'))
    mocks.exportDesktopLogArchive.mockRejectedValue(new Error('export failed'))
    renderPage()
    // 汇总读不到：页面保持客户端数据。
    expect(await screen.findByText('1.5 KB')).toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: '预览' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('预览失败', { description: 'preview failed' }),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '导出日志' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('导出失败', { description: 'export failed' }),
    )
    expect(mocks.saveLocalText).not.toHaveBeenCalled()
    expect(mocks.exportLogArchive).not.toHaveBeenCalled()
  })
})
