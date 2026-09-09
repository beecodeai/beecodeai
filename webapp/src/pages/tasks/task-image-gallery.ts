import { fromMarkdown } from 'mdast-util-from-markdown'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { transformMarkdownUrl } from '@/components/markdown/markdown-content'
import { isFileResourceUrl, withExtensionFallback } from '@/utils/file-resource-url'
import { hasTaskEventContent } from '@/utils/task-event-content'
import { type TaskDisplayItem, taskDisplayItemKey } from './task-display-items'

type MarkdownNode = {
  type: string
  url?: string
  alt?: string
  position?: { start?: { offset?: number } }
  children?: MarkdownNode[]
}

export type TaskImageGalleryItem = Extract<AttachmentPreviewTarget, { kind: 'image' }> & {
  galleryKey: string
}

function itemMarkdown(item: TaskDisplayItem): string | null {
  if (item.type === 'task_description') return item.description
  return hasTaskEventContent(item) ? item.content : null
}

function visitImages(
  node: MarkdownNode,
  prefix: string,
  fileAccessPaths: Record<string, string> | undefined,
  images: TaskImageGalleryItem[],
): void {
  if (node.type === 'image' && node.url) {
    const url = transformMarkdownUrl(node.url)
    const offset = node.position?.start?.offset
    if (url && offset !== undefined) {
      const attachmentSrc = isFileResourceUrl(url) ? url : undefined
      const filename = attachmentSrc
        ? withExtensionFallback(node.alt ?? '', attachmentSrc) || undefined
        : undefined
      images.push({
        kind: 'image',
        url,
        attachmentSrc,
        filename,
        alt: node.alt || undefined,
        galleryKey: `${prefix}:${offset}`,
        fileAccessPaths,
      })
    }
  }
  for (const child of node.children ?? []) {
    visitImages(child, prefix, fileAccessPaths, images)
  }
}

export function buildTaskImageGallery(items: TaskDisplayItem[]): TaskImageGalleryItem[] {
  const images: TaskImageGalleryItem[] = []
  for (const item of items) {
    const markdown = itemMarkdown(item)
    if (!markdown) continue
    visitImages(
      fromMarkdown(markdown) as MarkdownNode,
      taskDisplayItemKey(item),
      item.fileAccessPaths,
      images,
    )
  }
  return images
}
