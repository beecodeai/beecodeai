import { fromMarkdown } from 'mdast-util-from-markdown'
import { parseAttachmentRef } from './modules/attachment.js'

type MarkdownNode = {
  type: string
  url?: string
  children?: MarkdownNode[]
}

function visit(node: MarkdownNode, refs: Set<string>): void {
  if (
    (node.type === 'link' || node.type === 'image') &&
    node.url?.startsWith('mention://attachment/')
  ) {
    refs.add(parseAttachmentRef(node.url))
  }
  for (const child of node.children ?? []) visit(child, refs)
}

export function extractAttachmentRefs(markdown: string): string[] {
  const refs = new Set<string>()
  visit(fromMarkdown(markdown) as MarkdownNode, refs)
  return [...refs]
}
