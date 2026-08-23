import { describe, expect, it, vi } from 'vitest'
import { AttachmentModule, parseAttachmentRef } from '@/lib/sdk/modules/attachment.js'

const ID = '0198a123-4567-7890-abcd-ef0123456789'
const READY = {
  id: ID,
  attachmentRef: `mention://attachment/20260814/${ID}.txt`,
  filename: 'x.txt',
  mediaType: 'text/plain',
  sizeBytes: 1,
}

describe('central Attachment module', () => {
  it('rejects a file larger than 25 MiB before creating a request', async () => {
    const postForm = vi.fn()
    const attachment = new AttachmentModule({ postForm } as never)
    const file = new File([new Uint8Array(25 * 1024 * 1024 + 1)], 'large.bin')

    await expect(attachment.upload({ file })).rejects.toThrow('25 MiB')
    expect(postForm).not.toHaveBeenCalled()
  })

  it('uploads before Task creation using only the multipart file part', async () => {
    const postForm = vi.fn().mockResolvedValue(READY)
    const attachment = new AttachmentModule({ postForm } as never)
    const file = new File(['x'], 'x.txt', { type: 'text/plain' })

    await expect(attachment.upload({ file })).resolves.toEqual(READY)
    expect(postForm).toHaveBeenCalledWith(
      'attachment/upload',
      expect.any(FormData),
      600_000,
      undefined,
    )
    const form = postForm.mock.calls[0][1] as FormData
    expect([...form.keys()]).toEqual(['file'])
    expect(form.get('file')).toBe(file)
  })

  it('includes taskId for an existing Task without duplicating file metadata fields', async () => {
    const postForm = vi.fn().mockResolvedValue(READY)
    const attachment = new AttachmentModule({ postForm } as never)
    const file = new File(['x'], 'x.txt', { type: 'text/plain' })

    await attachment.upload({ taskId: 't-1', file })
    const form = postForm.mock.calls[0][1] as FormData
    expect([...form.keys()]).toEqual(['taskId', 'file'])
    expect(form.get('taskId')).toBe('t-1')
    expect(form.get('file')).toBe(file)
  })

  it('rejects a non-canonical contentRef from Server', async () => {
    const postForm = vi.fn().mockResolvedValue({ ...READY, attachmentRef: `20260814/${ID}.txt` })
    const attachment = new AttachmentModule({ postForm } as never)
    await expect(attachment.upload({ file: new File(['x'], 'x.txt') })).rejects.toThrow(
      'Invalid canonical Attachment contentRef',
    )
  })

  it('builds and reads the direct canonical GET URL', async () => {
    const post = vi.fn().mockResolvedValue(READY)
    const response = new Response('hello')
    const request = vi.fn().mockResolvedValue(response)
    const url = vi.fn(
      (method: string, query?: URLSearchParams) =>
        `https://server.test/api/${method}${query?.size ? `?${query}` : ''}`,
    )
    const attachment = new AttachmentModule({ post, request, url } as never)

    await expect(attachment.get(ID)).resolves.toEqual(READY)
    expect(attachment.downloadUrl(READY.attachmentRef)).toBe(
      `https://server.test/api/attachment/20260814/${ID}.txt`,
    )
    await expect(attachment.read(READY.attachmentRef)).resolves.toBe(response)
    expect(post).toHaveBeenCalledWith('attachment/get', { id: ID })
    expect(request).toHaveBeenCalledWith(
      `attachment/20260814/${ID}.txt`,
      new URLSearchParams(),
      undefined,
    )
  })

  it.each([
    'mention://attachment/',
    `mention://attachment/20260814/${ID}.txt?download=1`,
    'mention://attachment/20260814/not-a-uuid.txt',
    `https://files.example.test/20260814/${ID}.txt`,
  ])('rejects non-canonical ref %s', (value) => {
    expect(() => parseAttachmentRef(value)).toThrow('Invalid canonical Attachment contentRef')
  })
})
