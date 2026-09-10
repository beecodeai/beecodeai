/**
 * Markdown attachment 提取 — 从 markdown 内容中提取 mention://attachment/ 协议链接的相对路径
 *
 * 使用 marked lexer 解析 markdown AST，用官方 walkTokens 遍历，只提取真正的 link/image
 * token 的 mention://attachment/，不处理代码块（code）/行内代码（codespan）里的 mention://attachment/，
 * 避免正则误匹配（曾经用正则会把代码块里举例的假 attachment 也吃掉，甚至贪婪吞掉后续文本）。
 * 官方 walkTokens 覆盖所有容器结构（含表格单元格），避免手写遍历漏掉某类容器。
 */
import { lexer, type Token, walkTokens } from 'marked'

const ATTACHMENT_PREFIX = 'mention://attachment/'

/**
 * 从 markdown content 提取所有 mention://attachment/ 链接的相对路径（去重）。
 *
 * 只识别 markdown 链接/图片语法里的 mention://attachment/，例如：
 *   ![](mention://attachment/yyyymmdd/uuid.png)
 *   [文件名](mention://attachment/yyyymmdd/uuid.ext)
 * 代码块、行内代码、裸文本里的 mention://attachment/ 不被识别。
 */
export function extractAttachmentRelpaths(content: string): string[] {
  return extractAttachmentLinks(content).map((link) => link.relpath)
}

export function extractAttachmentLinks(content: string): Array<{ relpath: string; label: string }> {
  if (!content) return []
  const tokens = lexer(content)
  const links = new Map<string, string>()
  walkTokens(tokens, (token) => {
    const href = linkHref(token)
    if (href?.startsWith(ATTACHMENT_PREFIX)) {
      const relpath = href.slice(ATTACHMENT_PREFIX.length).trim()
      if (relpath && !links.has(relpath)) links.set(relpath, linkLabel(token))
    }
  })
  return [...links].map(([relpath, label]) => ({ relpath, label }))
}

/** 取 link/image token 的目标 URL（marked 里两者都用 href 字段存目标地址） */
function linkHref(token: Token): string | undefined {
  if ((token.type === 'link' || token.type === 'image') && 'href' in token) {
    const href = (token as { href: unknown }).href
    return typeof href === 'string' ? href : undefined
  }
  return undefined
}

function linkLabel(token: Token): string {
  if ((token.type === 'link' || token.type === 'image') && 'text' in token) {
    const text = (token as { text: unknown }).text
    if (typeof text === 'string') return text.replace(/^🎫\s*/, '').trim()
  }
  return ''
}
