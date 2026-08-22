/**
 * 电脑/资源页导航纯逻辑
 *
 * returnTo 语义：从任务首页健康提示等入口跳进资源监控页时带上来源路径，
 * Header 返回键优先回来源（如 /home），否则回退到调用方默认目标。
 * 只接受站内绝对路径，防开放重定向。
 */

export interface ComputerPageState {
  /** 创建成功后落到详情页时展开安装指引 */
  justCreated?: boolean
  /** 返回键的目标站内路径（如 /home） */
  returnTo?: string
}

function safeReturnTo(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null) return undefined
  const value = (state as { returnTo?: unknown }).returnTo
  if (typeof value !== 'string') return undefined
  // 仅接受单斜杠开头的站内绝对路径；//、协议相对与外部 URL 一律拒绝
  if (!value.startsWith('/') || value.startsWith('//')) return undefined
  return value
}

/** Header 返回键目标：合法站内 returnTo 优先，否则用默认目标 */
export function resolveBackTarget(state: unknown, fallback: string): string {
  return safeReturnTo(state) ?? fallback
}
