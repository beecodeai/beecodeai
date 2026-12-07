import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  tauri: false,
  invoke: vi.fn(),
}))

vi.mock('@/utils/platform', () => ({ isTauri: () => mocks.tauri }))
vi.mock('@/services/tauri-invoke', () => ({ tauriInvoke: mocks.invoke }))

import {
  exportDesktopLogArchive,
  hasDesktopLocalLogs,
  readDesktopLogPreview,
  readDesktopLogs,
} from '@/services/desktop-diagnostic-log'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.tauri = true
  mocks.invoke.mockResolvedValue({ segments: [], notes: [] })
})

describe('desktop-diagnostic-log', () => {
  it('只有 Tauri 桌面壳才认为有本机日志', () => {
    expect(hasDesktopLocalLogs()).toBe(true)
    mocks.tauri = false
    expect(hasDesktopLocalLogs()).toBe(false)
  })

  it('汇总与预览各走自己的命令', async () => {
    await readDesktopLogs()
    expect(mocks.invoke).toHaveBeenLastCalledWith('read_diagnostic_logs')
    await readDesktopLogPreview()
    expect(mocks.invoke).toHaveBeenLastCalledWith('read_diagnostic_log_preview')
  })

  it('导出把客户端正文与文件名交给 Rust', async () => {
    mocks.invoke.mockResolvedValue({ filename: 'x.txt', path: '/tmp/x.txt' })
    const result = await exportDesktopLogArchive({
      clientText: 'client text',
      filename: 'beecodeai-diagnostics-x.txt',
    })
    expect(mocks.invoke).toHaveBeenCalledWith('export_diagnostic_log', {
      clientText: 'client text',
      filename: 'beecodeai-diagnostics-x.txt',
    })
    expect(result).toEqual({ filename: 'x.txt', path: '/tmp/x.txt' })
  })

  it('取消返回 null', async () => {
    mocks.invoke.mockResolvedValue(null)
    await expect(
      exportDesktopLogArchive({ clientText: 'x', filename: 'x.txt' }),
    ).resolves.toBeNull()
  })
})
