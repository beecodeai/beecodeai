import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  platform: 'web',
  registerPlugin: vi.fn(),
  writeFile: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => mocks.platform },
  registerPlugin: mocks.registerPlugin,
}))

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Documents: 'DOCUMENTS' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: { writeFile: mocks.writeFile },
}))

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

import { resetFileDownloadPluginForTests, saveLocalBinary } from '@/plugins/file-download'

describe('saveLocalBinary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetFileDownloadPluginForTests()
    mocks.platform = 'web'
    Object.defineProperty(window, 'Capacitor', {
      value: { isNativePlatform: () => mocks.platform !== 'web' },
      configurable: true,
    })
    mocks.registerPlugin.mockReturnValue({
      saveLocalFile: vi.fn().mockResolvedValue({ status: 'saved' }),
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('Android 走原生 saveLocalFile 的 base64 + mimeType 分支', async () => {
    mocks.platform = 'android'
    const saveLocalFile = vi.fn().mockResolvedValue({ status: 'saved' })
    mocks.registerPlugin.mockReturnValue({ saveLocalFile })
    await saveLocalBinary('JVBERi0x', '文档.pdf', 'application/pdf')
    expect(mocks.registerPlugin).toHaveBeenCalledWith('FileDownload')
    expect(saveLocalFile).toHaveBeenCalledWith({
      base64: 'JVBERi0x',
      filename: '文档.pdf',
      mimeType: 'application/pdf',
    })
  })

  it('iOS 走 Filesystem writeFile（base64）到 Documents', async () => {
    mocks.platform = 'ios'
    mocks.writeFile.mockResolvedValue({ uri: 'file:///Documents/x.pdf' })
    await saveLocalBinary('JVBERi0x', '报告.pdf', 'application/pdf')
    expect(mocks.writeFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: '报告.pdf', data: 'JVBERi0x', directory: 'DOCUMENTS' }),
    )
    // 不重复 toast：成功提示由调用方统一给出
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('Web 用 Blob + 隐藏 <a download> 触发下载', async () => {
    const createObjectURL = vi.fn(() => 'blob:fake')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await saveLocalBinary('JVBERi0x', '网页.pdf', 'application/pdf')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(createObjectURL).toHaveBeenCalled()
    expect(click).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake')
    // 不重复 toast：成功提示由调用方统一给出
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })
})
