import { describe, expect, it, vi } from 'vitest'
import { buildAttachmentUrl, isAttachmentUrl, resolveAttachmentSrc } from '@/utils/attachment-url'

vi.mock('@/services/server-url', () => ({ getServerUrl: () => 'https://server.test' }))
describe('central attachment URLs', () => {
  it('uses the Server attachment download API instead of /uploads paths', () => {
    expect(buildAttachmentUrl('attachment://a-1', 'report.pdf')).toBe(
      'https://server.test/api/attachment/download?id=a-1&name=report.pdf',
    )
    expect(resolveAttachmentSrc('attachment://a-1')).toBe(
      'https://server.test/api/attachment/download?id=a-1',
    )
  })
  it('never treats arbitrary HTTP URLs as central attachments', () => {
    expect(isAttachmentUrl('http://daemon/uploads/a-1')).toBe(false)
    expect(buildAttachmentUrl('http://daemon/uploads/a-1', 'x')).toBe('http://daemon/uploads/a-1')
  })
})
