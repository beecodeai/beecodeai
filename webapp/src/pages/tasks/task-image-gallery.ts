import { buildMarkdownImageGallery } from '@/components/attachment-preview/image-gallery'
import type { ImageGalleryItem } from '@/components/attachment-preview/types'
import { hasTaskEventContent } from '@/utils/task-event-content'
import { type TaskDisplayItem, taskDisplayItemKey } from './task-display-items'

function itemMarkdown(item: TaskDisplayItem): string | null {
  if (item.type === 'task_description') return item.description
  return hasTaskEventContent(item) ? item.content : null
}

/** 任务详情图库：按时间线把任务描述、评论与带正文流程事件里的图片拼成一个序列。 */
export function buildTaskImageGallery(items: TaskDisplayItem[]): ImageGalleryItem[] {
  const images: ImageGalleryItem[] = []
  for (const item of items) {
    const markdown = itemMarkdown(item)
    if (!markdown) continue
    images.push(
      ...buildMarkdownImageGallery(markdown, taskDisplayItemKey(item), item.fileAccessPaths),
    )
  }
  return images
}
