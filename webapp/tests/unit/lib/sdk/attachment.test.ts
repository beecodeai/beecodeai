import { describe, expect, it, vi } from 'vitest'
import { AttachmentModule } from '@/lib/sdk/modules/attachment.js'

describe('central Attachment module', () => {
  it('binds upload bytes to a Task and returns the canonical Attachment', async () => {
    const postForm = vi
      .fn()
      .mockResolvedValue({ id: 'a-1', content_ref: 'attachment://a-1', status: 'ready' })
    const attachment = new AttachmentModule({ postForm } as never)
    const file = new File(['x'], 'x.txt', { type: 'text/plain' })
    await attachment.upload({ task_id: 't-1', file })
    expect(postForm).toHaveBeenCalledWith('attachment/upload', expect.any(FormData), 600_000)
    const form = postForm.mock.calls[0][1] as FormData
    expect(form.get('task_id')).toBe('t-1')
    expect(form.get('file')).toBe(file)
  })
})
