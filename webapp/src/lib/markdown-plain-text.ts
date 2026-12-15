/**
 * markdown-plain-text — Markdown → 纯文本（共享实现）
 *
 * 标题提取和以后任何「取摘要 / 纯文本」都走这里，不要写第二份正则替换。
 * 用项目现有的 remark 解析链（与 MarkdownContent 同一套插件），从 mdast 取文本：
 * - text：value
 * - link（mention://）：按引用类型处理 children 文字，不用 url——
 *   agent / user 的 @ 是称呼，整段不取；credential / repo 只去掉类型标记（🔑 / 📚）、
 *   保留名字；其它类型（附件 / 任务 / 记忆 / workfile / 团队）原样保留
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
import { MENTION_PREFIX, type MentionCategory } from '@/lib/mention-display'

const processor = unified().use(remarkParse).use(remarkGfmWithoutAutolinks).use(remarkBreaks)

function childrenText(node: Nodes): string {
  if (!('children' in node) || !Array.isArray(node.children)) return ''
  return (node.children as RootContent[]).map(nodeText).join('')
}

/** mention://<类型>/<id> 的类型；不是已知的引用类型时返回 null。 */
function mentionCategory(url: string): MentionCategory | null {
  if (!url.startsWith('mention://')) return null
  const name = url.slice('mention://'.length).split('/')[0]
  return name in MENTION_PREFIX ? (name as MentionCategory) : null
}

/**
 * mention 链接在纯文本里的文字。
 *
 * - agent / user：文字以 @ 开头是点名（称呼），名字是「交给谁做」的归属信息，不进标题；
 *   手写的、不带 @ 的人引用是普通引用，原样保留。
 * - credential / repo：去掉编辑器加的类型标记、保留名字——名字是任务涉及的对象。
 * - 其它 mention：原样保留，即使名字以 @ 开头（那不是类型标记，丢了会得到空标题）。
 */
function mentionPlainText(url: string, label: string): string {
  const category = mentionCategory(url)
  if (category === null) return label
  const prefix = MENTION_PREFIX[category]
  if (!label.startsWith(prefix)) return label
  if (category === 'agent' || category === 'user') return ''
  return label.slice(prefix.length).trimStart()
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
      return mentionPlainText(node.url, label)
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
