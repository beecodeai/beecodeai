import { describe, expect, it, vi } from 'vitest'
import { AttachmentModule, parseAttachmentRef } from '@/lib/sdk/modules/attachment.js'

const READY = {
  id: 'a-1',
  attachmentRef: 'attachment://20260814/a-1.txt',
  filename: 'x.txt',
  mediaType: 'text/plain',
  sizeBytes: 1,
}

describe('central Attachment module', () => {
  it('binds upload bytes to a Task and validates the canonical Attachment response', async () => {
    const postForm = vi.fn().mockResolvedValue(READY)
    const attachment = new AttachmentModule({ postForm } as never)
    const file = new File(['x'], 'x.txt', { type: 'text/plain' })

    await expect(attachment.upload({ taskId: 't-1', file })).resolves.toEqual(READY)
    expect(postForm).toHaveBeenCalledWith('attachment/upload', expect.any(FormData), 600_000)
    const form = postForm.mock.calls[0][1] as FormData
    expect(form.get('taskId')).toBe('t-1')
    expect(form.get('filename')).toBe('x.txt')
    expect(form.get('mediaType')).toBe('text/plain')
    expect(form.get('file')).toBe(file)
  })

  it('rejects a non-canonical contentRef from Server', async () => {
    const postForm = vi.fn().mockResolvedValue({ ...READY, attachmentRef: '20260814/a-1.txt' })
    const attachment = new AttachmentModule({ postForm } as never)
    await expect(
      attachment.upload({ taskId: 't-1', file: new File(['x'], 'x.txt') }),
    ).rejects.toThrow('Invalid canonical Attachment contentRef')
  })

  it('builds and reads the unique canonical GET URL', async () => {
    const post = vi.fn().mockResolvedValue(READY)
    const response = new Response('hello')
    const request = vi.fn().mockResolvedValue(response)
    const url = vi.fn(
      (method: string, query?: URLSearchParams) =>
        `https://server.test/api/${method}${query ? `?${query}` : ''}`,
    )
    const attachment = new AttachmentModule({ post, request, url } as never)

    await expect(attachment.get('a-1')).resolves.toEqual(READY)
    expect(attachment.downloadUrl('attachment://20260814/a-1.txt')).toBe(
      'https://server.test/api/attachment/download?ref=attachment%3A%2F%2F20260814%2Fa-1.txt',
    )
    await expect(attachment.read('attachment://20260814/a-1.txt')).resolves.toBe(response)
    expect(post).toHaveBeenCalledWith('attachment/get', { id: 'a-1' })
    expect(request).toHaveBeenCalledWith(
      'attachment/download',
      new URLSearchParams({ ref: 'attachment://20260814/a-1.txt' }),
      undefined,
    )
  })

  it.each([
    'attachment://',
    'attachment://folder/../a-1',
    'attachment://a-1?download=1',
    'https://files.example.test/a-1',
  ])('rejects non-canonical ref %s', (value) => {
    expect(() => parseAttachmentRef(value)).toThrow('Invalid canonical Attachment contentRef')
  })
})
