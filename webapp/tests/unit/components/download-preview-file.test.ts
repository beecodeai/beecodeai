import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { enqueueDownload } from '@/plugins/file-download'

vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))
const downloadUrl = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: async (ref: string) => ({ accessPath: downloadUrl(ref) }),
    },
  }),
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)

describe('downloadPreviewFile', () => {
  beforeEach(() => {
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    downloadUrl
      .mockReset()
      .mockReturnValue(
        'https://server.test/api/attachment/20260815/0c3947c7-51c8-43a7-a943-a22df6e3235b.bin',
      )
  })

  it('rejects arbitrary HTTP URLs before DownloadManager', async () => {
    await expect(downloadPreviewFile('https://files.example.test/a-1', 'a-1')).rejects.toThrow(
      '不支持下载此文件地址',
    )
    expect(downloadUrl).not.toHaveBeenCalled()
    expect(mockEnqueueDownload).not.toHaveBeenCalled()
  })

  it('uses the Attachment SDK generated Server URL for DownloadManager', async () => {
    await downloadPreviewFile(
      'mention://attachment/20260815/0c3947c7-51c8-43a7-a943-a22df6e3235b.bin',
      'report.txt',
    )
    expect(downloadUrl).toHaveBeenCalledWith(
      'mention://attachment/20260815/0c3947c7-51c8-43a7-a943-a22df6e3235b.bin',
    )
    expect(mockEnqueueDownload).toHaveBeenCalledWith({
      url: 'https://server.test/api/attachment/20260815/0c3947c7-51c8-43a7-a943-a22df6e3235b.bin?name=report.txt&download=1',
      filename: 'report.txt',
    })
  })
})
