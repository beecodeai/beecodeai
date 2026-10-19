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

import { openAttachment, openLink, openLinkInBrowser } from '@/utils/open-link'

describe('Tauri 桌面外链分支', () => {
  beforeEach(() => {
    mocks.tauriInvoke.mockReset()
    mocks.toastError.mockReset()
    vi.stubGlobal('isTauri', true)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('openLink 走内嵌 webview 命令', async () => {
    mocks.tauriInvoke.mockResolvedValue(undefined)
    await openLink('https://example.test/page')
    expect(mocks.tauriInvoke).toHaveBeenCalledWith('open_webview', {
      url: 'https://example.test/page',
    })
  })

  it('openLink 失败时提示', async () => {
    mocks.tauriInvoke.mockRejectedValue(new Error('bad url'))
    await openLink('https://example.test/page')
    expect(mocks.toastError).toHaveBeenCalledWith('无法打开网页，请稍后重试')
  })

  it('openAttachment 的 PDF 走内嵌 webview', async () => {
    mocks.tauriInvoke.mockResolvedValue(undefined)
    await openAttachment('https://files.test/download?name=doc.pdf')
    expect(mocks.tauriInvoke).toHaveBeenCalledWith('open_webview', {
      url: 'https://files.test/download?name=doc.pdf',
    })
  })

  it('openAttachment 的 Office 文件走 download_file', async () => {
    mocks.tauriInvoke.mockResolvedValue('/home/u/downloads/doc.docx')
    await openAttachment('https://files.test/download?name=doc.docx')
    expect(mocks.tauriInvoke).toHaveBeenCalledWith('download_file', {
      url: expect.stringContaining('download=1'),
      filename: 'doc.docx',
    })
  })

  it('openLinkInBrowser 走系统浏览器命令', async () => {
    mocks.tauriInvoke.mockResolvedValue(undefined)
    await openLinkInBrowser('https://oauth.test/authorize')
    expect(mocks.tauriInvoke).toHaveBeenCalledWith('open_external', {
      url: 'https://oauth.test/authorize',
    })
  })

  it('openLinkInBrowser 失败时提示', async () => {
    mocks.tauriInvoke.mockRejectedValue(new Error('no browser'))
    await openLinkInBrowser('https://oauth.test/authorize')
    expect(mocks.toastError).toHaveBeenCalledWith('无法打开浏览器，请稍后重试')
  })
})
