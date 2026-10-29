/**
 * URL 过滤：Markdown 与程序生成的链接/图片共用同一套协议白名单。
 *
 * 注意：raw HTML 的 <a>/<img> 也走这里（见 remark-html-tag-policy），
 * 与 Markdown 链接/图片保持一致；新增协议时只改这一处。
 */

/** 允许 http(s)/mailto/tel 与 mention://、attachment://；其他返回空串。 */
export function transformMarkdownUrl(url: string): string {
  if (/^(?:https?|mailto|tel):/i.test(url)) return url
  if (/^(?:mention|attachment):\/\//i.test(url)) return url
  return ''
}

/** raw <img src>：与 sanitize 的 src 协议保持一致，只允许 http(s)/mention/attachment；其他（data:、javascript:、相对路径等）按文字。 */
export function isAllowedImageSrc(url: string): boolean {
  const value = url.trim()
  if (!value) return false
  if (/^https?:/i.test(value)) return true
  if (/^(?:mention|attachment):\/\//i.test(value)) return true
  return false
}

/** raw <a href>：与 transformMarkdownUrl 完全一致；缺失或不允许时按文字。 */
export function isAllowedLinkHref(url: string): boolean {
  return transformMarkdownUrl(url.trim()) !== ''
}
