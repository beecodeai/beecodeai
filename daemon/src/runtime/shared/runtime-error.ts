/**
 * runtime session.error 事件的 error 对象描述工具，mimo / opencode 共用。
 *
 * 实测（43867 排查）：mimocode 的 session.error 可能只带 `{name}` 而没有 message
 * （如 AI_APICallError: Invalid API Key 场景，真实文案只在 worker 日志里），
 * 兜底文案（「MiMo session error」）会把真实错误掩盖。这里从 error 对象
 * 尽力提取可读内容，全部失败时序列化整个对象，保证 daemon 侧永远能看到
 * 真实错误内容，而不是无信息字符串。
 */
export function describeRuntimeError(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') return raw
  if (typeof raw !== 'object') return String(raw)
  const e = raw as Record<string, unknown>
  const parts = [e.name, e.message ?? readNestedMessage(e.data)]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .map(String)
  if (parts.length > 0) return parts.join(': ')
  return JSON.stringify(raw)
}

function readNestedMessage(data: unknown): unknown {
  if (
    data &&
    typeof data === 'object' &&
    typeof (data as { message?: unknown }).message === 'string'
  ) {
    return (data as { message: string }).message
  }
  return undefined
}
