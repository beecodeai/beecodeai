import { describe, expect, it, vi } from 'vitest'
import { CommentModule } from '@/lib/sdk/modules/comment.js'

describe('CommentModule attachment references', () => {
  it('submits exactly the canonical Markdown attachment refs as storage refs', async () => {
    const post = vi.fn().mockResolvedValue({ id: 1 })
    const comment = new CommentModule({ post } as never)
    await comment.create({
      taskId: 'task-1',
      authorType: 'human',
      content:
        '[file](attachment://20260814/a.txt) ![image](attachment://20260814/b.png) `attachment://ignored`',
    })
    expect(post).toHaveBeenCalledWith('comment/create', {
      taskId: 'task-1',
      authorType: 'human',
      content:
        '[file](attachment://20260814/a.txt) ![image](attachment://20260814/b.png) `attachment://ignored`',
      attachmentRefs: ['20260814/a.txt', '20260814/b.png'],
    })
  })
})
