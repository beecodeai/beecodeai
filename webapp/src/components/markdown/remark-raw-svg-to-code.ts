import type { Plugin } from 'unified'

interface MarkdownNode {
  type: string
  value?: string
  lang?: string
  children?: MarkdownNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
}

function isSvgStart(value: string): boolean {
  return /^<svg[\s>]/i.test(value.trim())
}

function isSvgEnd(value: string): boolean {
  return /<\/svg>\s*$/i.test(value.trim())
}

function paragraphSvgSource(child: MarkdownNode, source: string): string | null {
  const start = child.position?.start?.offset
  const end = child.position?.end?.offset
  if (start === undefined || end === undefined) return null
  const raw = source.slice(start, end).trim()
  return isSvgStart(raw) && isSvgEnd(raw) ? raw : null
}

function convertSvgHtmlBlocks(node: MarkdownNode, blockLevel: boolean, source: string): void {
  const children = node.children
  if (!children) return
  const converted: MarkdownNode[] = []
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]
    if (child === undefined) continue
    if (blockLevel && child.type === 'paragraph' && source) {
      const raw = paragraphSvgSource(child, source)
      if (raw !== null) {
        converted.push({ type: 'code', lang: 'svg', value: raw })
        continue
      }
    }
    if (
      blockLevel &&
      child.type === 'html' &&
      child.value !== undefined &&
      isSvgStart(child.value)
    ) {
      let value = child.value
      let last = index
      while (!isSvgEnd(value) && last + 1 < children.length) {
        const next = children[last + 1]
        if (next?.type !== 'html' || next.value === undefined) break
        last += 1
        value = `${value}\n${next.value}`
      }
      if (isSvgEnd(value)) {
        converted.push({ type: 'code', lang: 'svg', value: value.trim() })
        index = last
        continue
      }
    }
    convertSvgHtmlBlocks(child, false, source)
    converted.push(child)
  }
  node.children = converted
}

/**
 * 把正文里块级裸 `<svg>…</svg>` 的 html 节点转成 lang=svg 的代码节点，
 * 复用 ` ```svg ` 的渲染路径。
 *
 * 全局 raw HTML 已开启（见 markdown-content 的 rehype-raw），本插件在 remark 阶段
 * 先把块级 SVG 收成代码节点，避免被 sanitize 拆掉。只处理块级（root 直接子节点）；
 * 句子里内联的 `<svg>` 不走这里，会按文字显示（raw HTML 白名单只收 21 个行内/折叠标签）。
 */
export const remarkRawSvgToCode: Plugin = () => (tree, file) => {
  const root = tree as unknown as MarkdownNode
  const source = typeof file?.value === 'string' ? file.value : ''
  convertSvgHtmlBlocks(root, root.type === 'root', source)
}
