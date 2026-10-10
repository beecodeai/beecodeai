import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'

function visit(node: Nodes, callback: (node: Nodes) => void): void {
  callback(node)
  if ('children' in node) for (const child of node.children) visit(child, callback)
}
export function extractAttachmentRefs(markdown: string): Set<string> {
  const refs = new Set<string>()
  visit(fromMarkdown(markdown), (node) => {
    if (
      (node.type === 'link' || node.type === 'image') &&
      node.url.startsWith('mention://attachment/')
    )
      refs.add(node.url.slice('mention://attachment/'.length))
  })
  return refs
}
