import { describe, expect, it } from 'vitest'
import {
  ATTACHMENT_REF_PATTERN,
  attachmentFilePath,
  attachmentRef,
  attachmentRelativePath,
  parseAttachmentRef,
} from '../../src/attachment-ref.js'

describe('attachment ref', () => {
  it('parses the integer id form and rejects legacy or malformed refs', () => {
    expect(parseAttachmentRef('mention://attachment/8123.png')).toEqual({
      id: 8123,
      extension: 'png',
    })
    expect(parseAttachmentRef('8123.PNG')).toEqual({ id: 8123, extension: 'png' })
    expect(() =>
      parseAttachmentRef('mention://attachment/20260925/01a0daa9-74cd-75ac-adcf-1814118e1f31.png'),
    ).toThrowError()
    expect(() => parseAttachmentRef('mention://attachment/0.png')).toThrowError()
    expect(() => parseAttachmentRef('mention://attachment/8123')).toThrowError()
    expect(ATTACHMENT_REF_PATTERN.test('12.tar.gz')).toBe(false)
  })

  it('builds the wire ref and the dated disk path from a row', () => {
    const row = { id: 8123, extension: 'png', createdAt: Date.UTC(2026, 8, 30) }
    expect(attachmentRef(row)).toBe('mention://attachment/8123.png')
    expect(attachmentRelativePath(row)).toBe('20260930/8123.png')
    expect(attachmentFilePath('/root', row)).toBe('/root/20260930/8123.png')
  })
})
