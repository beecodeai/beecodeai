/**
 * 文件响应安全头（附件 / 工作文件）。
 *
 * - `nosniff`：禁止浏览器按内容猜测 MIME。
 * - HTML / SVG / XHTML 及其它 XML 会被浏览器当顶层文档渲染，脚本或样式可执行；用 CSP
 *   sandbox 把它们放进 opaque origin：保留脚本与表单能力，但不带 `allow-same-origin`，
 *   读不到应用同源的 `localStorage` / cookie，也不能做顶层跳转。
 */
export const fileResponseSecurityHeaders = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const

export const documentSandboxCsp =
  'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups'

/**
 * 会被浏览器当顶层文档渲染、且可能执行脚本或加载外部资源的 MediaType。
 * 除 HTML/SVG 外，XHTML 与其它 XML（含 XSLT/feed）同样按文档沙盒——
 * 响应 CSP 只对文档导航生效，对 in-app fetch 子资源无影响。
 */
function isDocumentMediaType(mainType: string): boolean {
  return (
    mainType === 'text/html' ||
    mainType === 'application/xml' ||
    mainType === 'text/xml' ||
    mainType.endsWith('+xml')
  )
}

/** 只有会被浏览器当文档渲染的类型需要 sandbox CSP；图片/文本等子资源不受影响。 */
export function contentSecurityPolicyForMediaType(mediaType: string): string | undefined {
  const mainType = mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
  return isDocumentMediaType(mainType) ? documentSandboxCsp : undefined
}
