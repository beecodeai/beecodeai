import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  tauriInvoke: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/services/tauri-invoke', () => ({ tauriInvoke: mocks.tauriInvoke }))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'web' },
  registerPlugin: () => ({}),
}))

import { enqueueDownload, localBinaryLocationLabel, saveLocalText } from '@/plugins/file-download'

describe('Tauri 桌面下载分支', () => {
  beforeEach(() => {
    mocks.tauriInvoke.mockReset()
    mocks.toastSuccess.mockReset()
    mocks.toastError.mockReset()
    vi.stubGlobal('isTauri', true)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('saveLocalText 成功时回传落盘文件名', async () => {
    mocks.tauriInvoke.mockResolvedValue('/home/u/downloads/beecodeai-diagnostics-1.txt')
    await expect(saveLocalText('log', 'beecodeai-diagnostics-1.txt')).resolves.toBe(
      'beecodeai-diagnostics-1.txt',
    )
    expect(mocks.tauriInvoke).toHaveBeenCalledWith('save_file', {
      filename: 'beecodeai-diagnostics-1.txt',
      text: 'log',
    })
  })

  it('saveLocalText 取消（null）时不报错、返回 null', async () => {
    mocks.tauriInvoke.mockResolvedValue(null)
    await expect(saveLocalText('log', 'a.txt')).resolves.toBeNull()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('saveLocalText 写盘失败向上抛错', async () => {
    mocks.tauriInvoke.mockRejectedValue(new Error('保存失败：permission denied'))
    await expect(saveLocalText('log', 'a.txt')).rejects.toThrow('permission denied')
  })

  it('enqueueDownload 成功返回 success + 路径', async () => {
    mocks.tauriInvoke.mockResolvedValue('/home/u/downloads/report.zip')
    await expect(
      enqueueDownload({ url: 'https://s.test/a', filename: 'report.zip' }),
    ).resolves.toEqual({
      downloadId: -1,
      status: 'success',
      localUri: '/home/u/downloads/report.zip',
    })
    expect(mocks.tauriInvoke).toHaveBeenCalledWith('download_file', {
      url: 'https://s.test/a',
      filename: 'report.zip',
    })
  })

  it('enqueueDownload 取消返回 canceled、不报错', async () => {
    mocks.tauriInvoke.mockResolvedValue(null)
    await expect(enqueueDownload({ url: 'https://s.test/a', filename: 'a.bin' })).resolves.toEqual({
      downloadId: -1,
      status: 'canceled',
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('enqueueDownload 失败返回 failed 并提示', async () => {
    mocks.tauriInvoke.mockRejectedValue(new Error('HTTP 404'))
    await expect(enqueueDownload({ url: 'https://s.test/a', filename: 'a.bin' })).resolves.toEqual({
      downloadId: -1,
      status: 'failed',
    })
    expect(mocks.toastError).toHaveBeenCalledWith('下载失败', { description: 'a.bin' })
  })

  it('桌面保存位置文案', () => {
    expect(localBinaryLocationLabel()).toBe('你选择的位置')
  })
})
