import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { enqueueDownload } from '@/plugins/file-download'

vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))
const downloadUrl = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ attachment: { downloadUrl } }),
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)

describe('downloadPreviewFile', () => {
  beforeEach(() => {
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    downloadUrl
      .mockReset()
      .mockReturnValue('https://server.test/api/attachment/download?id=att-1&download=1')
  })

  it('rejects arbitrary HTTP and Daemon URLs before DownloadManager', async () => {
    await expect(downloadPreviewFile('http://daemon/uploads/a-1', 'x.txt')).rejects.toThrow(
      '不支持下载此附件地址',
    )
    expect(downloadUrl).not.toHaveBeenCalled()
    expect(mockEnqueueDownload).not.toHaveBeenCalled()
  })

  it('uses the Attachment SDK generated Server URL for DownloadManager', async () => {
    await downloadPreviewFile('attachment://att-1', '/tmp/photo.png')
    expect(downloadUrl).toHaveBeenCalledWith('attachment://att-1', 'photo.png', true)
    expect(mockEnqueueDownload).toHaveBeenCalledWith({
      url: 'https://server.test/api/attachment/download?id=att-1&download=1',
      filename: 'photo.png',
    })
  })
})
