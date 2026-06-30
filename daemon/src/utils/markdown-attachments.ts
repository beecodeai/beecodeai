/**
 * Markdown attachment 提取 — 从 markdown 内容中提取 attachment:// 协议链接的相对路径
 *
 * 使用 marked lexer 解析 markdown AST，只遍历真正的 link/image token，不处理代码块
 * （code）/行内代码（codespan）里的 attachment://，避免正则误匹配（与 markdown-mentions.ts
 * 同一思路：曾经用正则会把代码块里举例的假 attachment 也吃掉，甚至贪婪吞掉后续文本）。
 */
import { lexer, type Token } from 'marked'

const ATTACHMENT_PREFIX = 'attachment://'

/**
 * 从 markdown content 提取所有 attachment:// 链接的相对路径（去重）。
 *
 * 只识别 markdown 链接/图片语法里的 attachment://，例如：
 *   ![](attachment://yyyymmdd/uuid.png)
 *   [文件名](attachment://yyyymmdd/uuid.ext)
 * 代码块、行内代码、裸文本里的 attachment:// 不被识别。
 */
export function extractAttachmentRelpaths(content: string): string[] {
  if (!content) return []
  const tokens = lexer(content)
  const relpaths = new Set<string>()
  walkTokens(tokens, (token) => {
    const href = linkHref(token)
    if (href?.startsWith(ATTACHMENT_PREFIX)) {
      const relpath = href.slice(ATTACHMENT_PREFIX.length).trim()
      if (relpath) relpaths.add(relpath)
    }
  })
  return [...relpaths]
}

/** 取 link/image token 的目标 URL（marked 里两者都用 href 字段存目标地址） */
function linkHref(token: Token): string | undefined {
  if ((token.type === 'link' || token.type === 'image') && 'href' in token) {
    const href = (token as { href: unknown }).href
    return typeof href === 'string' ? href : undefined
  }
  return undefined
}

/** 递归遍历 marked tokens 树（包括 inline tokens 和 list items） */
function walkTokens(tokens: Token[], callback: (token: Token) => void): void {
  for (const token of tokens) {
    callback(token)
    if ('tokens' in token && Array.isArray(token.tokens)) {
      walkTokens(token.tokens as Token[], callback)
    }
    if ('items' in token && Array.isArray(token.items)) {
      for (const item of token.items) {
        callback(item)
        if ('tokens' in item && Array.isArray(item.tokens)) {
          walkTokens(item.tokens as Token[], callback)
        }
      }
    }
  }
}
