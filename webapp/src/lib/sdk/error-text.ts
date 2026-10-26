/**
 * errorText — 用户可见错误文案的默认定位机制（不含任何业务码 / 文案）。
 * errorSummary — 只取可读正文（不含错误码），仅供产品要求「主文案不带码、原始码只进查看详情」的表面。
 * formatErrorDetail — 原始错误详情（code/stack/message）的唯一提取点，供诊断详情展示与用户截图。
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

/**
 * 可读正文（不含错误码）。除 errorText 外的第二个出口故意收窄：
 * 调用方必须同时把原始错误放进「查看详情」（formatErrorDetail），否则错误码就丢了。
 */
export function errorSummary(error: unknown, fallback = ''): string {
  const body = toErrorInfo(error).message?.trim() ?? ''
  return body || fallback
}

export function errorText(error: unknown, text?: string): string {
  const info = toErrorInfo(error)
  const body = text ?? info.message ?? ''
  const composed = info.code
    ? body.length > 0
      ? `${body}（错误码：${info.code}）`
      : `错误码：${info.code}`
    : body
  console.error(error, '[errorText]', info.code ?? '')
  return composed
}

/**
 * 提取原始错误详情（错误码 + 堆栈/消息），供用户截图给开发者排查。
 * 与 errorText 同属「读取原始错误对象」的单点；这里是诊断详情，不面向界面文案。
 * 注意：V8 的 Error.stack 首行本身就是 `Error: <message>`，有 stack 时不要再拼 name+message，否则重复。
 */
export function formatErrorDetail(cause: unknown): string {
  if (cause && typeof cause === 'object') {
    const value = cause as { code?: unknown; message?: unknown; name?: unknown; stack?: unknown }
    const code = value.code === undefined ? undefined : String(value.code)
    const prefix = code ? `[code=${code}] ` : ''
    const stack = typeof value.stack === 'string' && value.stack ? value.stack : ''
    if (stack) return `${prefix}${stack}`
    const name = typeof value.name === 'string' && value.name ? `${value.name}: ` : ''
    const message = typeof value.message === 'string' && value.message ? value.message : ''
    if (message || code) return `${prefix}${name}${message}`
    try {
      return `${prefix}${JSON.stringify(cause)}`
    } catch {
      return `${prefix}${String(cause)}`
    }
  }
  return String(cause)
}
