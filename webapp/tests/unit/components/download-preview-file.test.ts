import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { enqueueDownload } from '@/plugins/file-download'

vi.mock('@/plugins/file-download', () => ({
  enqueueDownload: vi.fn(),
  extractFilename: (url: string) => new URL(url).pathname.split('/').pop() || 'download',
}))

const mockEnqueueDownload = vi.mocked(enqueueDownload)

describe('downloadPreviewFile', () => {
  beforeEach(() => {
    mockEnqueueDownload.mockReset()
    mockEnqueueDownload.mockResolvedValue({ downloadId: 1, status: 'enqueued' })
  })

  it('rejects non-HTTP image data instead of sending an unusable URL to DownloadManager', async () => {
    await expect(downloadPreviewFile('data:image/png;base64,AAAA', 'preview.png')).rejects.toThrow(
      '不支持下载此图片地址',
    )
    expect(mockEnqueueDownload).not.toHaveBeenCalled()
  })

  it('sets the download query and uses the basename of a path title', async () => {
    await downloadPreviewFile('https://example.com/photo.png?name=photo.png', '/tmp/photo.png')

    expect(mockEnqueueDownload).toHaveBeenCalledWith({
      url: 'https://example.com/photo.png?name=photo.png&download=1',
      filename: 'photo.png',
    })
  })
})
