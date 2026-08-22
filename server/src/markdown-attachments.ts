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
export function rewriteAttachmentRefs(markdown: string, refs: ReadonlyMap<string, string>): string {
  const replacements: Array<{ start: number; end: number; value: string }> = []
  visit(fromMarkdown(markdown), (node) => {
    if ((node.type !== 'link' && node.type !== 'image') || !node.position) return
    const oldRef = node.url.startsWith('mention://attachment/')
      ? node.url.slice('mention://attachment/'.length)
      : null
    const newRef = oldRef ? refs.get(oldRef) : undefined
    if (!newRef) return
    const start = node.position.start.offset
    const end = node.position.end.offset
    if (start === undefined || end === undefined) throw new Error('MarkdownPositionUnavailable')
    const oldUrl = `mention://attachment/${oldRef}`
    const relative = markdown.slice(start, end).indexOf(oldUrl)
    if (relative < 0) throw new Error('MarkdownAttachmentUrlUnavailable')
    replacements.push({
      start: start + relative,
      end: start + relative + oldUrl.length,
      value: `mention://attachment/${newRef}`,
    })
  })
  let result = markdown
  for (const replacement of replacements.sort((a, b) => b.start - a.start))
    result = result.slice(0, replacement.start) + replacement.value + result.slice(replacement.end)
  return result
}
