import { describe, expect, it, vi } from 'vitest'
import { buildAttachmentUrl, isAttachmentUrl, resolveAttachmentSrc } from '@/utils/attachment-url'

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    attachment: {
      downloadUrl: (ref: string) =>
        `https://server.test/api/attachment/${ref.slice('attachment://'.length)}`,
    },
  }),
}))
describe('central attachment URLs', () => {
  it('uses the Server attachment download API instead of /uploads paths', () => {
    expect(
      buildAttachmentUrl(
        'attachment://20260815/737c191a-ed52-450b-ac65-5083c9971bdd.bin',
        'report.pdf',
      ),
    ).toBe('https://server.test/api/attachment/20260815/737c191a-ed52-450b-ac65-5083c9971bdd.bin')
    expect(
      resolveAttachmentSrc('attachment://20260815/737c191a-ed52-450b-ac65-5083c9971bdd.bin'),
    ).toBe('https://server.test/api/attachment/20260815/737c191a-ed52-450b-ac65-5083c9971bdd.bin')
  })
  it('never treats arbitrary HTTP URLs as central attachments', () => {
    expect(isAttachmentUrl('https://files.example.test/a-1')).toBe(false)
    expect(buildAttachmentUrl('https://files.example.test/a-1', 'x')).toBe(
      'https://files.example.test/a-1',
    )
  })
})
