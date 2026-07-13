/**
 * system 消息处理器 — V4 seq-based IDs
 *
 * 创建面向用户可见的 SystemBlock：
 * - notification / status → 系统通知
 * - init → 会话初始化信息
 * - unknown_content → 未识别的 contentType 消息（完整保留用于排查）
 *
 * 其余 subtype 走通用 fallback，创建带 headline 的 SystemBlock。
 * 不区分 runtime —— 所有未识别的系统消息都展示，不丢数据。
 */
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'

export function handleSystemMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const seq = msg._seq as number | undefined
  const subtype = msg.subtype as string | undefined

  // unknown_content: HTTP 加载时未识别的 contentType 消息（完整保留便于排查）
  if (subtype === 'unknown_content') {
    const contentType = (msg.contentType as string) || 'unknown'
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'warning',
      headline: `未知消息类型: ${contentType}`,
      detail: (msg.content as string) || JSON.stringify(msg, null, 2),
    })
    return
  }

  if (subtype === 'notification' || subtype === 'status') {
    const text =
      (msg.message as string) || (msg.status as string) || (msg.text as string) || subtype
    // stop-hook-error / immediate 级别通知 → warning
    const key = msg.key as string | undefined
    const priority = msg.priority as string | undefined
    const isWarning = priority === 'immediate' || (key != null && /error/i.test(key))
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: isWarning ? 'warning' : 'info',
      headline: text,
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  if (subtype === 'init') {
    const model = (msg.model as string) || 'unknown'
    const cwd = (msg.cwd as string) || ''
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'info',
      headline: `会话初始化 · ${model} · ${cwd}`,
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  const headline = subtype ? `${msg.type}/${subtype}` : (msg.type as string)
  session.blocks.push({
    type: 'system',
    id: `sys:${seq!}`,
    variant: 'info',
    headline,
    detail: JSON.stringify(msg, null, 2),
  })
}
