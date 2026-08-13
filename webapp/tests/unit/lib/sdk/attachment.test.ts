import { describe, expect, it, vi } from 'vitest'
import { AttachmentModule, parseAttachmentRef } from '@/lib/sdk/modules/attachment.js'

const READY = {
  id: 'a-1',
  taskId: 't-1',
  ownerKind: 'task',
  ownerId: null,
  filename: 'x.txt',
  mediaType: 'text/plain',
  sizeBytes: 1,
  contentRef: 'attachment://a-1',
  status: 'ready' as const,
  createdAt: 1,
  updatedAt: 1,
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

  it('rejects a mismatched or non-canonical contentRef from Server', async () => {
    const postForm = vi.fn().mockResolvedValue({ ...READY, contentRef: 'attachment://other' })
    const attachment = new AttachmentModule({ postForm } as never)
    await expect(
      attachment.upload({ taskId: 't-1', file: new File(['x'], 'x.txt') }),
    ).rejects.toThrow('Attachment contentRef does not match id')
  })

  it('uses the canonical id for metadata, read, and SDK-owned download URLs', async () => {
    const post = vi.fn().mockResolvedValue(READY)
    const request = vi.fn().mockResolvedValue(new Response('hello'))
    const url = vi.fn().mockReturnValue('https://server.test/api/attachment/download?id=a-1')
    const attachment = new AttachmentModule({ post, request, url } as never)

    await expect(attachment.get('attachment://a-1')).resolves.toEqual(READY)
    await attachment.read('attachment://a-1')
    expect(post).toHaveBeenCalledWith('attachment/get', { id: 'a-1' })
    expect(request).toHaveBeenCalledWith('attachment/download', { id: 'a-1' }, undefined)
    expect(attachment.downloadUrl('attachment://a-1')).toBe(
      'https://server.test/api/attachment/download?id=a-1',
    )
  })

  it.each([
    'attachment://',
    'attachment://folder/a-1',
    'attachment://a-1?download=1',
    'https://files.example.test/a-1',
  ])('rejects non-canonical ref %s', (value) => {
    expect(() => parseAttachmentRef(value)).toThrow('Invalid canonical Attachment contentRef')
  })
})
