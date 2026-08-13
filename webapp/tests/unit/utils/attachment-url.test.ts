import { describe, expect, it, vi } from 'vitest'
import { buildAttachmentUrl, isAttachmentUrl, resolveAttachmentSrc } from '@/utils/attachment-url'

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    attachment: {
      downloadUrl: (ref: string, name?: string) =>
        `https://server.test/api/attachment/download?id=${ref.slice('attachment://'.length)}${name ? `&name=${name}` : ''}`,
    },
  }),
}))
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
    expect(isAttachmentUrl('https://files.example.test/a-1')).toBe(false)
    expect(buildAttachmentUrl('https://files.example.test/a-1', 'x')).toBe(
      'https://files.example.test/a-1',
    )
  })
})
