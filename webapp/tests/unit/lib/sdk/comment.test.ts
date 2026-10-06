import { describe, expect, it, vi } from 'vitest'
import { CommentModule } from '@/lib/sdk/modules/comment.js'

const FILE = '1.txt'
const IMAGE = '2.png'

describe('CommentModule attachment references', () => {
  it('submits exactly the canonical Markdown attachment refs as storage refs', async () => {
    const post = vi.fn().mockResolvedValue({ id: 1 })
    const comment = new CommentModule({
      post,
      resolveFileAccessPaths: (paths: unknown) => paths,
    } as never)
    const content = `[file](mention://attachment/${FILE}) ![image](mention://attachment/${IMAGE}) \`mention://attachment/3.txt\``
    await comment.create({ taskId: 'task-1', authorType: 'human', content })
    expect(post).toHaveBeenCalledWith('comment/create', {
      taskId: 'task-1',
      authorType: 'human',
      content,
      attachmentRefs: [FILE, IMAGE],
    })
  })
})
