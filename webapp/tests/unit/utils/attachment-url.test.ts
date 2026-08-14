import { describe, expect, it } from 'vitest'
import { getAttachmentId, isAttachmentUrl } from '@/utils/attachment-url'

describe('canonical attachment refs', () => {
  it('recognizes canonical refs without creating a browser URL', () => {
    expect(isAttachmentUrl('attachment://a-1')).toBe(true)
    expect(getAttachmentId('attachment://a-1')).toBe('a-1')
  })

  it('never treats arbitrary HTTP URLs as central attachments', () => {
    expect(isAttachmentUrl('https://files.example.test/a-1')).toBe(false)
  })
})
