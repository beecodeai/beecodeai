/**
 * 正文 raw HTML 标签策略（v10）。
 *
 * 只认 21 个标签：18 个非 void 必须配对才渲染；br/hr 单个生效；img 必须有
 * 允许协议的 src。其余标签、未知标签、不完整标签一律转成文字。
 *
 * 配对用 parse5 Parser 的 sourceCodeLocation.endTag，不能靠正则或“片段末尾”；
 * stray closing 用 parse5 Tokenizer 的源码 token（Parser 会丢掉未匹配的结束标签）。
 * 注释、doctype 不在这里处理，保持 raw 交给 rehype-sanitize 隐藏。
 */
import { parseFragment, type Token, type TokenHandler, Tokenizer } from 'parse5'
import type { Plugin } from 'unified'
import { isAllowedImageSrc, isAllowedLinkHref } from './markdown-url'

/** 正文 raw HTML 的产品白名单；顺序即展示/测试顺序。 */
export const MARKDOWN_RAW_HTML_TAGS = [
  'a',
  'b',
  'br',
  'code',
  'del',
  'details',
  'em',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'mark',
  's',
  'small',
  'strike',
  'strong',
  'sub',
  'summary',
  'sup',
  'u',
] as const

const SUPPORTED = new Set<string>(MARKDOWN_RAW_HTML_TAGS)
interface MarkdownNode {
  type: string
  value?: string
  children?: MarkdownNode[]
}

interface P5Location {
  startTag?: { startOffset: number }
  endTag?: { startOffset: number; endOffset: number }
}

interface P5Node {
  tagName?: string
  attrs?: { name: string; value: string }[]
  childNodes?: P5Node[]
  sourceCodeLocation?: P5Location
}

interface SourceToken {
  type: 'start' | 'end'
  name: string
  start: number
  end: number
}

interface ElementInfo {
  parent: number
  index: number
  sourceName: string
  start: number
  hasEnd: boolean
  endStart?: number
  attrs: { name: string; value: string }[]
}

function tokenize(html: string): SourceToken[] {
  const tokens: SourceToken[] = []
  const handler: TokenHandler = {
    onStartTag(token: Token.TagToken) {
      if (!token.location) return
      tokens.push({
        type: 'start',
        name: token.tagName.toLowerCase(),
        start: token.location.startOffset,
        end: token.location.endOffset,
      })
    },
    onEndTag(token: Token.TagToken) {
      if (!token.location) return
      tokens.push({
        type: 'end',
        name: token.tagName.toLowerCase(),
        start: token.location.startOffset,
        end: token.location.endOffset,
      })
    },
    // 注释、doctype 保持 raw，由 sanitize 隐藏；不能当文字显示。
    onComment() {
      // 注释保持 raw，交给 sanitize 隐藏。
    },
    onDoctype() {
      // doctype 保持 raw，交给 sanitize 隐藏。
    },
    onEof() {
      // tokenizer 生命周期钩子，无需处理。
    },
    onCharacter() {
      // 字符/token 不参与标签判定。
    },
    onNullCharacter() {
      // 字符/token 不参与标签判定。
    },
    onWhitespaceCharacter() {
      // 字符/token 不参与标签判定。
    },
  }
  const tokenizer = new Tokenizer({ sourceCodeLocationInfo: true }, handler)
  tokenizer.write(html, true)
  return tokens.sort((a, b) => a.start - b.start)
}

function parseElements(
  html: string,
  tokens: SourceToken[],
): { elements: ElementInfo[]; byStart: Map<number, ElementInfo>; byEnd: Map<number, ElementInfo> } {
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true }) as unknown as P5Node
  const elements: ElementInfo[] = []
  const byStart = new Map<number, ElementInfo>()
  const byEnd = new Map<number, ElementInfo>()
  const startNames = new Map<number, string>()
  for (const token of tokens) {
    if (token.type === 'start') startNames.set(token.start, token.name)
  }
  const walk = (node: P5Node, parent: number) => {
    const location = node.sourceCodeLocation
    if (location?.startTag && node.tagName) {
      const index = elements.length
      const start = location.startTag.startOffset
      const info: ElementInfo = {
        parent,
        index,
        sourceName: startNames.get(start) ?? node.tagName.toLowerCase(),
        start,
        hasEnd: Boolean(location.endTag),
        endStart: location.endTag?.startOffset,
        attrs: node.attrs ?? [],
      }
      elements.push(info)
      byStart.set(start, info)
      if (info.endStart !== undefined) byEnd.set(info.endStart, info)
      for (const child of node.childNodes ?? []) walk(child, index)
      return
    }
    for (const child of node.childNodes ?? []) walk(child, parent)
  }
  for (const child of fragment.childNodes ?? []) walk(child, -1)
  return { elements, byStart, byEnd }
}

function attr(element: ElementInfo, name: string): string | undefined {
  return element.attrs.find((item) => item.name === name)?.value
}

function escapeHtmlTag(source: string): string {
  return source.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function processScope(htmlChildren: MarkdownNode[]): void {
  let combined = ''
  const chunks: { node: MarkdownNode; base: number; end: number }[] = []
  for (const node of htmlChildren) {
    if (combined) combined += '\n'
    const base = combined.length
    combined += node.value ?? ''
    chunks.push({ node, base, end: combined.length })
  }
  const tokens = tokenize(combined)
  const { elements, byStart, byEnd } = parseElements(combined, tokens)

  const isBrokenDetails = (element: ElementInfo): boolean => {
    if (element.sourceName !== 'details') return false
    if (!element.hasEnd) return true
    return elements.some(
      (child) => child.parent === element.index && child.sourceName === 'summary' && !child.hasEnd,
    )
  }

  const isLiteral = (element: ElementInfo): boolean => {
    const tag = element.sourceName
    if (!SUPPORTED.has(tag)) return true
    if (tag === 'br' || tag === 'hr') return false
    if (tag === 'img') {
      const src = attr(element, 'src')
      return src === undefined || !isAllowedImageSrc(src)
    }
    if (tag === 'details') return isBrokenDetails(element)
    if (tag === 'summary') {
      const parent = element.parent >= 0 ? elements[element.parent] : undefined
      if (!parent) return true
      if (parent.sourceName !== 'details' || isBrokenDetails(parent)) return true
      return !element.hasEnd
    }
    if (tag === 'a') {
      const href = attr(element, 'href')
      if (href === undefined || !isAllowedLinkHref(href)) return true
      return !element.hasEnd
    }
    return !element.hasEnd
  }

  for (const chunk of chunks) {
    const value = chunk.node.value ?? ''
    let output = ''
    let cursor = 0
    for (const token of tokens) {
      if (token.start < chunk.base || token.start >= chunk.end) continue
      // 跨节点的标签不是合法 Markdown 结构，保持原样，避免改坏相邻节点。
      if (token.end > chunk.end) continue
      const element = token.type === 'start' ? byStart.get(token.start) : byEnd.get(token.start)
      const shouldEscape = !element || isLiteral(element)
      const localStart = token.start - chunk.base
      const localEnd = token.end - chunk.base
      output += value.slice(cursor, localStart)
      output += shouldEscape
        ? escapeHtmlTag(combined.slice(token.start, token.end))
        : combined.slice(token.start, token.end)
      cursor = localEnd
    }
    chunk.node.value = output + value.slice(cursor)
  }
}

function visit(node: MarkdownNode): void {
  if (!Array.isArray(node.children)) return
  const htmlChildren = node.children.filter(
    (child) => child.type === 'html' && typeof child.value === 'string',
  )
  if (htmlChildren.length > 0) processScope(htmlChildren)
  for (const child of node.children) {
    if (child.type !== 'html') visit(child)
  }
}

/**
 * 把正文 raw HTML 里不在白名单、未配对、协议不允许的标签转成文字；
 * 白名单内配对完整的标签保持 raw，交给 rehype-raw + sanitize 渲染。
 */
export const remarkHtmlTagPolicy: Plugin = () => (tree) => {
  visit(tree as unknown as MarkdownNode)
}
