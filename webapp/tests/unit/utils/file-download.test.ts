import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  platform: 'web',
  registerPlugin: vi.fn(),
  readdir: vi.fn(),
  getUri: vi.fn(),
  writeFile: vi.fn(),
  downloadFile: vi.fn(),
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
  Filesystem: { readdir: mocks.readdir, getUri: mocks.getUri, writeFile: mocks.writeFile },
}))

vi.mock('@capacitor/file-transfer', () => ({
  FileTransfer: { downloadFile: mocks.downloadFile },
}))

vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))

import { APP_ENV, deploymentDisplayName } from '@/constants/env'
import {
  enqueueDownload,
  extractFilename,
  resetFileDownloadPluginForTests,
  sanitizeFilename,
  saveLocalText,
} from '@/plugins/file-download'

describe('extractFilename', () => {
  it('从 ?name= 提取展示名（优先）', () => {
    expect(extractFilename('https://files.example.test/download?id=a-1&name=test.zip')).toBe(
      'test.zip',
    )
  })

  it('?name= 不存在时回退 pathname basename', () => {
    expect(extractFilename('https://files.example.test/uuid.docx')).toBe('uuid.docx')
  })

  it('无效 URL 返回 "download"', () => {
    expect(extractFilename('not-a-url')).toBe('download')
  })

  it('空字符串返回 "download"', () => {
    expect(extractFilename('')).toBe('download')
  })

  it('?name= 包含特殊字符时正常提取', () => {
    expect(extractFilename('https://files.example.test/download?id=a-1&name=hello world.pdf')).toBe(
      'hello world.pdf',
    )
  })
})

describe('sanitizeFilename', () => {
  it('removes path traversal and invalid path-component characters', () => {
    expect(sanitizeFilename('../folder\\bad:name\u0000.pdf')).toBe('_folder_bad_name_.pdf')
    expect(sanitizeFilename('..')).toBe('download')
  })

  it('keeps the extension while limiting the UTF-8 path-component size', () => {
    const result = sanitizeFilename(`${'附件'.repeat(200)}.pdf`)
    expect(result).toMatch(/\.pdf$/)
    expect(new TextEncoder().encode(result).length).toBeLessThanOrEqual(240)
  })
})

describe('enqueueDownload', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetFileDownloadPluginForTests()
    mocks.platform = 'web'
    delete (window as unknown as { Capacitor?: unknown }).Capacitor
    mocks.readdir.mockResolvedValue({ files: [] })
    mocks.getUri.mockImplementation(({ path }: { path: string }) =>
      Promise.resolve({ uri: `file:///Documents/${path}` }),
    )
    mocks.downloadFile.mockImplementation(({ path }: { path: string }) => Promise.resolve({ path }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('triggers a hidden anchor download on web without adding query parameters', async () => {
    const url = 'https://server.test/api/attachment/1.bin'
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const append = vi.spyOn(document.body, 'appendChild')

    await enqueueDownload({ url, filename: 'report.zip' })

    expect(click).toHaveBeenCalledTimes(1)
    expect(append).toHaveBeenCalledTimes(1)
    const anchor = append.mock.calls[0]?.[0] as HTMLAnchorElement
    expect(anchor.tagName).toBe('A')
    expect(anchor.getAttribute('href')).toBe(url)
    expect(anchor.download).toBe('report.zip')
    expect(anchor.isConnected).toBe(false)
    expect(open).not.toHaveBeenCalled()
  })

  it('keeps Android on the existing native DownloadManager plugin', async () => {
    const nativeDownload = vi.fn().mockResolvedValue({ downloadId: 42, status: 'enqueued' })
    mocks.platform = 'android'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    mocks.registerPlugin.mockReturnValue({ enqueueDownload: nativeDownload })

    const result = await enqueueDownload({ url: 'http://server.test/file', filename: 'file.zip' })

    expect(result).toEqual({ downloadId: 42, status: 'enqueued' })
    expect(nativeDownload).toHaveBeenCalledWith({
      url: 'http://server.test/file',
      filename: 'file.zip',
    })
    expect(mocks.readdir).not.toHaveBeenCalled()
  })

  it('Android 存储权限被拒时提示一次并返回 failed', async () => {
    const denial = Object.assign(new Error('storage permission denied'), {
      code: 'PERMISSION_DENIED',
    })
    mocks.platform = 'android'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    mocks.registerPlugin.mockReturnValue({ enqueueDownload: vi.fn().mockRejectedValue(denial) })

    const result = await enqueueDownload({ url: 'http://server.test/file', filename: 'file.zip' })

    expect(result).toEqual({ downloadId: -1, status: 'failed' })
    expect(mocks.toastError).toHaveBeenCalledWith('下载需要存储权限，请在系统设置中允许后重试')
  })

  it('Android 其它失败仍向上抛出，保留调用方既有提示', async () => {
    mocks.platform = 'android'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    mocks.registerPlugin.mockReturnValue({
      enqueueDownload: vi.fn().mockRejectedValue(new Error('Download failed: boom')),
    })

    await expect(
      enqueueDownload({ url: 'http://server.test/file', filename: 'file.zip' }),
    ).rejects.toThrow('Download failed: boom')
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('downloads iOS files to Documents and avoids case-insensitive filename collisions', async () => {
    mocks.platform = 'ios'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    mocks.readdir.mockResolvedValue({ files: [{ name: 'REPORT.PDF' }] })

    const result = await enqueueDownload({
      url: 'http://server.test/file?download=1',
      filename: 'report.pdf',
    })

    expect(mocks.getUri).toHaveBeenCalledWith({
      directory: 'DOCUMENTS',
      path: 'report (1).pdf',
    })
    expect(mocks.downloadFile).toHaveBeenCalledWith({
      url: 'http://server.test/file?download=1',
      path: 'file:///Documents/report (1).pdf',
      progress: true,
    })
    expect(result).toEqual({
      downloadId: -1,
      status: 'success',
      localUri: 'file:///Documents/report (1).pdf',
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      `已保存到 文件 > 在我的 iPhone/iPad 上 > ${deploymentDisplayName(APP_ENV)}`,
      { description: 'report (1).pdf' },
    )
  })

  it('reserves filenames across concurrent iOS downloads', async () => {
    mocks.platform = 'ios'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    let finishFirst: (() => void) | undefined
    mocks.downloadFile
      .mockImplementationOnce(
        ({ path }: { path: string }) =>
          new Promise((resolve) => {
            finishFirst = () => resolve({ path })
          }),
      )
      .mockImplementationOnce(({ path }: { path: string }) => Promise.resolve({ path }))

    const first = enqueueDownload({ url: 'http://server.test/one', filename: 'same.zip' })
    await vi.waitFor(() => expect(mocks.downloadFile).toHaveBeenCalledTimes(1))
    const second = enqueueDownload({ url: 'http://server.test/two', filename: 'same.zip' })
    await expect(second).resolves.toMatchObject({ status: 'success' })
    finishFirst?.()
    await expect(first).resolves.toMatchObject({ status: 'success' })

    expect(mocks.getUri).toHaveBeenNthCalledWith(1, {
      directory: 'DOCUMENTS',
      path: 'same.zip',
    })
    expect(mocks.getUri).toHaveBeenNthCalledWith(2, {
      directory: 'DOCUMENTS',
      path: 'same (1).zip',
    })
  })

  it('does not release another download reservation when setup fails', async () => {
    mocks.platform = 'ios'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    let finishFirst: (() => void) | undefined
    mocks.downloadFile.mockImplementationOnce(
      ({ path }: { path: string }) =>
        new Promise((resolve) => {
          finishFirst = () => resolve({ path })
        }),
    )

    const first = enqueueDownload({ url: 'http://server.test/one', filename: 'same.zip' })
    await vi.waitFor(() => expect(mocks.downloadFile).toHaveBeenCalledTimes(1))
    mocks.readdir.mockRejectedValueOnce(new Error('filesystem unavailable'))

    await expect(
      enqueueDownload({ url: 'http://server.test/two', filename: 'same.zip' }),
    ).resolves.toMatchObject({ status: 'failed' })
    await expect(
      enqueueDownload({ url: 'http://server.test/three', filename: 'same.zip' }),
    ).resolves.toMatchObject({ status: 'success' })
    finishFirst?.()
    await expect(first).resolves.toMatchObject({ status: 'success' })

    expect(mocks.getUri).toHaveBeenLastCalledWith({
      directory: 'DOCUMENTS',
      path: 'same (1).zip',
    })
  })

  it('shows an explicit iOS failure instead of falling back to a browser', async () => {
    mocks.platform = 'ios'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failure = new Error('network down')
    mocks.downloadFile.mockRejectedValue(failure)

    const result = await enqueueDownload({
      url: 'http://server.test/file',
      filename: 'file.zip',
    })

    expect(result).toEqual({ downloadId: -1, status: 'failed' })
    expect(mocks.toastError).toHaveBeenCalledWith('下载失败', { description: 'file.zip' })
    expect(consoleError).toHaveBeenCalledWith(failure, '[file-download] iOS download failed')
    expect(open).not.toHaveBeenCalled()
  })
})

describe('saveLocalText', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetFileDownloadPluginForTests()
    mocks.platform = 'web'
    delete (window as unknown as { Capacitor?: unknown }).Capacitor
    mocks.writeFile.mockResolvedValue(undefined)
    if (typeof URL.createObjectURL !== 'function') {
      Object.defineProperty(URL, 'createObjectURL', {
        value: () => 'blob:test',
        configurable: true,
      })
    }
    if (typeof URL.revokeObjectURL !== 'function') {
      Object.defineProperty(URL, 'revokeObjectURL', {
        value: () => undefined,
        configurable: true,
      })
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('web：Blob + 隐藏 <a download>，并提示已导出', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const append = vi.spyOn(document.body, 'appendChild')

    const savedName = await saveLocalText('hello world', 'diagnostics.log')
    // revokeObjectURL 延迟到下一 tick，避免下载尚未开始就失效
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const anchor = append.mock.calls[0]?.[0] as HTMLAnchorElement
    expect(anchor.tagName).toBe('A')
    expect(anchor.getAttribute('href')).toBe('blob:test')
    expect(anchor.download).toBe('diagnostics.log')
    expect(click).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test')
    expect(savedName).toBe('diagnostics.log')
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('Android：调用原生 saveLocalFile 并返回平台实际文件名', async () => {
    mocks.platform = 'android'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    const saveLocalFile = vi.fn().mockResolvedValue({ status: 'saved' })
    mocks.registerPlugin.mockReturnValue({ saveLocalFile })

    const savedName = await saveLocalText('hello', 'diagnostics.log')

    expect(savedName).toBe('diagnostics.log')
    expect(saveLocalFile).toHaveBeenCalledWith({ text: 'hello', filename: 'diagnostics.log' })
    expect(mocks.writeFile).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('iOS：Filesystem.writeFile 到 Documents 并返回文件名（提示由调用方统一给）', async () => {
    mocks.platform = 'ios'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })

    const savedName = await saveLocalText('hello', 'diagnostics.log')

    expect(savedName).toBe('diagnostics.log')
    expect(mocks.writeFile).toHaveBeenCalledWith({
      directory: 'DOCUMENTS',
      path: 'diagnostics.log',
      data: 'hello',
      encoding: 'utf8',
      recursive: true,
    })
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('对文件名做 sanitize，避免路径穿越', async () => {
    mocks.platform = 'android'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    const saveLocalFile = vi.fn().mockResolvedValue({ status: 'saved' })
    mocks.registerPlugin.mockReturnValue({ saveLocalFile })

    await saveLocalText('hello', '../bad:name.log')

    expect(saveLocalFile).toHaveBeenCalledWith({ text: 'hello', filename: '_bad_name.log' })
  })

  it('Android 下载与文本保存共用一次 FileDownload 注册', async () => {
    mocks.platform = 'android'
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    const nativeEnqueue = vi.fn().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    const saveLocalFile = vi.fn().mockResolvedValue({ status: 'saved' })
    mocks.registerPlugin.mockReturnValue({ enqueueDownload: nativeEnqueue, saveLocalFile })

    await enqueueDownload({ url: 'http://server.test/file', filename: 'a.bin' })
    await saveLocalText('hello', 'b.log')

    expect(mocks.registerPlugin).toHaveBeenCalledTimes(1)
    expect(mocks.registerPlugin).toHaveBeenCalledWith('FileDownload')
    expect(saveLocalFile).toHaveBeenCalledWith({ text: 'hello', filename: 'b.log' })
  })
})
