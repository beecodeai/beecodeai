import { describe, expect, it, vi } from 'vitest'
import {
  buildFileResourceUrl,
  isFileResourceUrl,
  resolveFileResourceSrc,
  withExtensionFallback,
} from '@/utils/file-resource-url'

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    attachment: {
      downloadUrl: (ref: string) =>
        `https://server.test/api/attachment/${ref.slice('mention://attachment/'.length)}`,
    },
    workfile: {
      downloadUrl: (ref: string) =>
        `https://server.test/api/workfile/${ref.slice('mention://workfile/'.length)}`,
    },
  }),
}))

describe('file resource URLs', () => {
  it('routes Workfile references through the Server live relay', () => {
    const ref = 'mention://workfile/12/345.png'
    expect(isFileResourceUrl(ref)).toBe(true)
    expect(buildFileResourceUrl(ref)).toBe('https://server.test/api/workfile/12/345.png')
    expect(resolveFileResourceSrc(ref)).toBe('https://server.test/api/workfile/12/345.png')
  })

  it('keeps Attachment routing and rejects arbitrary URLs', () => {
    const attachment = 'mention://attachment/20260815/737c191a-ed52-450b-ac65-5083c9971bdd.bin'
    expect(buildFileResourceUrl(attachment)).toContain('/api/attachment/')
    expect(isFileResourceUrl('https://files.example.test/a')).toBe(false)
    expect(buildFileResourceUrl('https://files.example.test/a')).toBe(
      'https://files.example.test/a',
    )
  })

  it('keeps the existing Attachment fallback while naming an empty Workfile link as a file', () => {
    expect(
      withExtensionFallback(
        '',
        'mention://attachment/20260815/737c191a-ed52-450b-ac65-5083c9971bdd.bin',
      ),
    ).toBe('附件')
    expect(withExtensionFallback('', 'mention://workfile/12/345.md')).toBe('文件')
  })
})
