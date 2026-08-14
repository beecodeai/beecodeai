import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { downloadAttachmentNative } from '@/plugins/file-download'

const read = vi.fn()
const downloadEndpoint = vi.fn(() => 'https://server.test/api/attachment/download')
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ attachment: { read, downloadEndpoint } }),
}))
vi.mock('@/plugins/file-download', () => ({ downloadAttachmentNative: vi.fn() }))
const isCapacitor = vi.fn(() => false)
vi.mock('@/utils/platform', () => ({ isCapacitor: () => isCapacitor() }))

const mockNativeDownload = vi.mocked(downloadAttachmentNative)

describe('downloadPreviewFile', () => {
  beforeEach(() => {
    read.mockReset().mockResolvedValue({
      blob: new Blob(['hello'], { type: 'text/plain' }),
      filename: 'server.txt',
      mediaType: 'text/plain',
      sizeBytes: 5,
    })
    downloadEndpoint.mockClear()
    mockNativeDownload.mockReset().mockResolvedValue({ downloadId: -1, status: 'success' })
    isCapacitor.mockReturnValue(false)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  })

  it('rejects missing Task context and arbitrary HTTP URLs before any request', async () => {
    await expect(downloadPreviewFile('', 'attachment://a-1', 'x.txt')).rejects.toThrow(
      '缺少 Task 上下文',
    )
    await expect(
      downloadPreviewFile('task-1', 'https://files.example.test/a-1', 'x.txt'),
    ).rejects.toThrow('不支持下载此附件地址')
    expect(read).not.toHaveBeenCalled()
    expect(mockNativeDownload).not.toHaveBeenCalled()
  })

  it('POST-reads validated bytes and revokes the browser Blob URL', async () => {
    await downloadPreviewFile('task-1', 'attachment://att-1', '/tmp/photo.png')
    expect(read).toHaveBeenCalledWith('task-1', 'attachment://att-1')
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:download')
  })

  it('passes only the POST endpoint and canonical body to Android', async () => {
    isCapacitor.mockReturnValue(true)
    await downloadPreviewFile('task-1', 'attachment://att-1', 'photo.png')
    expect(mockNativeDownload).toHaveBeenCalledWith({
      url: 'https://server.test/api/attachment/download',
      taskId: 'task-1',
      attachmentRef: 'attachment://att-1',
      filename: 'photo.png',
    })
    expect(read).not.toHaveBeenCalled()
  })
})
