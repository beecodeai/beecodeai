/**
 * errorText — 用户可见错误文案的唯一定位机制（不含任何业务码 / 文案）。
 *
 * AUTH-05 契约（提案终稿 §3.1）：
 * - 正文 = text ?? message；text 仅用于「界面按 code 分支」时本业务显式给的文案，不是兜底。
 * - 有 code 时附「（错误码：CODE）」；本地错误无 code 时不带括号。
 * - 原始错误进 console 供诊断；界面不出现英文与「CODE: 」前缀。
 */
type ErrorInfo = { code?: string; message?: string }

function toErrorInfo(error: unknown): ErrorInfo {
  if (typeof error === 'string' && error.length > 0) return { message: error }
  if (error && typeof error === 'object') {
    const value = error as { code?: unknown; message?: unknown }
    const code = typeof value.code === 'string' && value.code.length > 0 ? value.code : undefined
    const message =
      typeof value.message === 'string' && value.message.length > 0 ? value.message : undefined
    if (code !== undefined || message !== undefined) return { code, message }
  }
  return {}
}

export function errorText(error: unknown, text?: string): string {
  const info = toErrorInfo(error)
  const body = text ?? info.message ?? ''
  const composed = info.code
    ? body.length > 0
      ? `${body}（错误码：${info.code}）`
      : `错误码：${info.code}`
    : body
  if (error !== null && error !== undefined) console.error('[errorText]', info.code ?? '', error)
  return composed
}
