import { fromMarkdown } from 'mdast-util-from-markdown'
import { transformMarkdownUrl } from '@/components/markdown/markdown-content'
import { isFileResourceUrl, withExtensionFallback } from '@/utils/file-resource-url'
import type { ImageGalleryItem } from './types'

type MarkdownNode = {
  type: string
  url?: string
  alt?: string
  position?: { start?: { offset?: number } }
  children?: MarkdownNode[]
}

function visitImages(
  node: MarkdownNode,
  prefix: string,
  fileAccessPaths: Record<string, string> | undefined,
  images: ImageGalleryItem[],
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

/**
 * 从一段 Markdown 按出现顺序收集可预览图片。
 *
 * 任务详情图库与附件正文内的图片共用这一份解析：prefix 与渲染时传入的
 * `imagePreviewKeyPrefix` 相同，保证点击目标与图库项的 `galleryKey` 对齐。
 */
export function buildMarkdownImageGallery(
  markdown: string,
  prefix: string,
  fileAccessPaths?: Record<string, string>,
): ImageGalleryItem[] {
  const images: ImageGalleryItem[] = []
  visitImages(fromMarkdown(markdown) as MarkdownNode, prefix, fileAccessPaths, images)
  return images
}
