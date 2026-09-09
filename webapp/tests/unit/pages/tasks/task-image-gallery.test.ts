import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import { buildTaskDisplayItems, type TaskDisplayItem } from '@/pages/tasks/task-display-items'
import { buildTaskImageGallery } from '@/pages/tasks/task-image-gallery'

describe('buildTaskImageGallery', () => {
  it('collects task images in timeline and Markdown order', () => {
    const attachment = 'mention://attachment/20260909/11111111-1111-4111-8111-111111111111.png'
    const events: TaskEvent[] = [
      {
        id: 2,
        taskId: 1,
        type: 'comment',
        authorId: 53,
        authorType: 'agent',
        createdAt: 2,
        content: `![第二张](${attachment})\n\n![第三张](https://example.com/third.png)`,
        fileAccessPaths: { [attachment]: 'https://server.test/second.png' },
      },
    ]
    const items = buildTaskDisplayItems(
      {
        id: 1,
        description: '![第一张](https://example.com/first.png)',
        createdAt: 1,
      },
      events,
    )

    expect(buildTaskImageGallery(items)).toEqual([
      expect.objectContaining({
        galleryKey: '1__description:0',
        url: 'https://example.com/first.png',
        alt: '第一张',
      }),
      expect.objectContaining({
        galleryKey: expect.stringMatching(/^2:/),
        url: attachment,
        attachmentSrc: attachment,
        filename: '第二张.png',
        fileAccessPaths: { [attachment]: 'https://server.test/second.png' },
      }),
      expect.objectContaining({
        galleryKey: expect.stringMatching(/^2:/),
        url: 'https://example.com/third.png',
        alt: '第三张',
      }),
    ])
  })

  it('ignores image-like text in code and ordinary file links', () => {
    const items: TaskDisplayItem[] = [
      {
        type: 'task_description',
        id: 'description',
        createdAt: 1,
        description:
          '`![内联代码](https://example.com/code.png)`\n\n```md\n![代码块](https://example.com/fenced.png)\n```\n\n[普通链接](https://example.com/file.png)',
      },
    ]

    expect(buildTaskImageGallery(items)).toEqual([])
  })
})
