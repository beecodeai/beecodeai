/**
 * markdown-plain-text — Markdown → 纯文本（共享实现）
 *
 * 标题提取和以后任何「取摘要 / 纯文本」都走这里，不要写第二份正则替换。
 * 用项目现有的 remark 解析链（与 MarkdownContent 同一套插件），从 mdast 取文本：
 * - text：value
 * - link（mention://）：children 文字，去掉开头 @；不用 url
 * - break：\n（编辑器里按一次换行就是 break，必须启用 remarkBreaks）
 * - paragraph / heading 结束：\n
 * - inlineCode：value
 * - image：跳过（图片不进标题）
 * - code：value（代码块按纯文本取）
 */
import type { Nodes, RootContent } from 'mdast'
import remarkBreaks from 'remark-breaks'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { remarkGfmWithoutAutolinks } from '@/components/markdown/remark-gfm-without-autolinks'

const processor = unified().use(remarkParse).use(remarkGfmWithoutAutolinks).use(remarkBreaks)

function childrenText(node: Nodes): string {
  if (!('children' in node) || !Array.isArray(node.children)) return ''
  return (node.children as RootContent[]).map(nodeText).join('')
}

function nodeText(node: RootContent | Nodes): string {
  switch (node.type) {
    case 'text':
      return node.value
    case 'inlineCode':
    case 'code':
      return node.value
    case 'break':
      return '\n'
    case 'paragraph':
    case 'heading':
      return childrenText(node) + '\n'
    case 'link': {
      const label = childrenText(node)
      return node.url.startsWith('mention://') ? label.replace(/^@/, '') : label
    }
    case 'image':
      return ''
    case 'list':
    case 'listItem':
    case 'blockquote':
    case 'emphasis':
    case 'strong':
    case 'delete':
    case 'linkReference':
    case 'table':
    case 'tableRow':
    case 'tableCell':
      return childrenText(node)
    default:
      return 'children' in node ? childrenText(node) : ''
  }
}

/** Markdown → 纯文本：行尾空白删掉、连续空白合并、首尾 trim；换行保留。 */
export function markdownToPlainText(markdown: string): string {
  if (!markdown.trim()) return ''
  const tree = processor.parse(markdown)
  return (tree.children as RootContent[])
    .map(nodeText)
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 任务标题 = 纯文本按边界（换行 或 第一个句末标点）取第一段非空片段，
 * 去掉末尾句末标点。描述始终是用户输入原文，调用方不要再改。
 */
export function extractTaskTitle(markdown: string): string {
  const plain = markdownToPlainText(markdown)
  if (!plain) return ''
  for (const segment of plain.split(/[\n。！？!?；]/)) {
    const title = segment.trim()
    if (title) return title
  }
  return ''
}

/** 提交时拆分：描述 = 原文（只 trim 首尾空白）；标题从同一段文字派生。 */
export function splitTaskInput(raw: string): { title: string; description: string } {
  const description = raw.replace(/\r\n/g, '\n').trim()
  return { title: extractTaskTitle(description), description }
}
