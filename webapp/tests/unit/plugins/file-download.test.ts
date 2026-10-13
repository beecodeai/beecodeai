import { beforeEach, describe, expect, it, vi } from 'vitest'

const { saveLocalFile, mocks } = vi.hoisted(() => ({
  saveLocalFile: vi.fn(),
  mocks: { platform: 'android', capacitor: true },
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => mocks.platform },
  registerPlugin: () => ({ saveLocalFile, enqueueDownload: vi.fn() }),
}))
vi.mock('@/utils/platform', () => ({ isCapacitor: () => mocks.capacitor }))

import { resetFileDownloadPluginForTests, saveLocalBinary } from '@/plugins/file-download'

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
