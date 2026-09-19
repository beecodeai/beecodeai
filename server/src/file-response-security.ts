/**
 * 文件响应安全头（附件 / 工作文件）。
 *
 * - `nosniff`：禁止浏览器按内容猜测 MIME。
 * - SVG / HTML 会被浏览器当顶层文档渲染，脚本可执行；用 CSP sandbox 把它们放进
 *   opaque origin：保留脚本与表单能力，但不带 `allow-same-origin`，读不到应用同源的
 *   `localStorage` / cookie，也不能做顶层跳转。
 */
export const fileResponseSecurityHeaders = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const

export const documentSandboxCsp =
  'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups'

/** 只有会被浏览器当文档渲染的类型需要 sandbox CSP；图片/文本等子资源不受影响。 */
export function contentSecurityPolicyForMediaType(mediaType: string): string | undefined {
  const mainType = mediaType.split(';')[0]?.trim().toLowerCase() ?? ''
  return mainType === 'image/svg+xml' || mainType === 'text/html' ? documentSandboxCsp : undefined
}
