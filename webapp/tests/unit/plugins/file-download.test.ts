import { beforeEach, describe, expect, it, vi } from 'vitest'

const { saveLocalFile, enqueueDownload, mocks } = vi.hoisted(() => ({
  saveLocalFile: vi.fn(),
  enqueueDownload: vi.fn(),
  mocks: { platform: 'android', capacitor: true },
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => mocks.platform },
  registerPlugin: () => ({ saveLocalFile, enqueueDownload }),
}))
vi.mock('@/utils/platform', () => ({ isCapacitor: () => mocks.capacitor }))

import {
  enqueueDownload as enqueueDownloadForTest,
  resetFileDownloadPluginForTests,
  saveLocalBinary,
} from '@/plugins/file-download'

describe('saveLocalBinary 回传实际落盘文件名', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetFileDownloadPluginForTests()
    mocks.platform = 'android'
    mocks.capacitor = true
  })

  it('平台返回 filename 时用它（MediaStore 自动改名场景）', async () => {
    saveLocalFile.mockResolvedValue({ status: 'saved', filename: 'doc (1).pdf' })
    await expect(saveLocalBinary('AAAA', 'doc.pdf', 'application/pdf')).resolves.toMatchObject({
      filename: 'doc (1).pdf',
    })
  })

  it('平台不返回 filename 时回退请求名', async () => {
    saveLocalFile.mockResolvedValue({ status: 'saved' })
    await expect(saveLocalBinary('AAAA', 'doc.pdf', 'application/pdf')).resolves.toMatchObject({
      filename: 'doc.pdf',
    })
  })
})

describe('enqueueDownload 交给系统前消毒文件名', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetFileDownloadPluginForTests()
    mocks.platform = 'android'
    mocks.capacitor = true
  })

  it.each([
    ['../../x.txt', '_.._x.txt'],
    ['sub/../../x.txt', 'sub_.._.._x.txt'],
    ['report.pdf', 'report.pdf'],
    ['..', 'download'],
  ])('filename %s 交给系统前变成 %s', async (input, expected) => {
    enqueueDownload.mockResolvedValue({ downloadId: 3, status: 'enqueued' })
    await enqueueDownloadForTest({ url: 'https://example.com/a.bin', filename: input })
    expect(enqueueDownload).toHaveBeenCalledWith({
      url: 'https://example.com/a.bin',
      filename: expected,
    })
  })

  it('没有 filename 时从 URL 的 name 参数推导并消毒', async () => {
    enqueueDownload.mockResolvedValue({ downloadId: 2, status: 'enqueued' })
    await enqueueDownloadForTest({ url: 'https://example.com/dl?name=../../x.txt' })
    expect(enqueueDownload).toHaveBeenCalledWith({
      url: 'https://example.com/dl?name=../../x.txt',
      filename: '_.._x.txt',
    })
  })

  it('没有 filename 也没有 name 参数时用路径 basename', async () => {
    enqueueDownload.mockResolvedValue({ downloadId: 4, status: 'enqueued' })
    await enqueueDownloadForTest({ url: 'https://example.com/sub/report.pdf' })
    expect(enqueueDownload).toHaveBeenCalledWith({
      url: 'https://example.com/sub/report.pdf',
      filename: 'report.pdf',
    })
  })
})
