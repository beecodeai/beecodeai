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

  it('POSTs Task/ref and returns canonical exact bytes including an empty file', async () => {
    const post = vi.fn().mockResolvedValue(READY)
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('hello', {
          headers: {
            'Content-Type': 'Application/Octet-Stream',
            'Content-Length': '5',
            'X-Attachment-Filename': 'note.txt',
            'X-Attachment-Media-Type': 'text/plain',
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': '0',
            'X-Attachment-Filename': 'empty.bin',
            'X-Attachment-Media-Type': 'application/octet-stream',
          },
        }),
      )
    const attachment = new AttachmentModule({ post, request } as never)

    await expect(attachment.get('a-1')).resolves.toEqual(READY)
    await expect(attachment.read('t-1', 'attachment://a-1')).resolves.toMatchObject({
      filename: 'note.txt',
      mediaType: 'text/plain',
      sizeBytes: 5,
    })
    await expect(attachment.read('t-1', 'attachment://empty')).resolves.toMatchObject({
      filename: 'empty.bin',
      sizeBytes: 0,
    })
    expect(post).toHaveBeenCalledWith('attachment/get', { id: 'a-1' })
    expect(request).toHaveBeenNthCalledWith(
      1,
      'attachment/download',
      { taskId: 't-1', attachmentRef: 'attachment://a-1' },
      undefined,
    )
    expect(request).toHaveBeenNthCalledWith(
      2,
      'attachment/download',
      { taskId: 't-1', attachmentRef: 'attachment://empty' },
      undefined,
    )
  })

  it.each([
    ['filename', 'bad name.txt', 'text/plain', '5', 'hello'],
    ['media type', 'valid.txt', 'not-a-mime', '5', 'hello'],
    ['length', 'valid.txt', 'text/plain', '4', 'hello'],
    ['oversize', 'valid.txt', 'text/plain', String(100 * 1024 * 1024 + 1), ''],
  ])('fails closed for invalid %s headers or bytes', async (_kind, filename, mediaType, length, body) => {
    const request = vi.fn().mockResolvedValue(
      new Response(body, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': length,
          'X-Attachment-Filename': filename,
          'X-Attachment-Media-Type': mediaType,
        },
      }),
    )
    const attachment = new AttachmentModule({ request } as never)
    await expect(attachment.read('t-1', 'attachment://a-1')).rejects.toThrow(
      'Invalid Attachment response',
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
