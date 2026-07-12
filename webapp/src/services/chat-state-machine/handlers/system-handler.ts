/**
 * system 消息处理器 — V4 seq-based IDs
 *
 * 只创建面向用户可见的 SystemBlock：
 * - notification / status → 系统通知
 * - init → 会话初始化信息
 *
 * 跳过内部事件：
 * - thinking_tokens → 高频事件（67k+/session），不面向用户
 * - task_started → tool 启动已在 ToolUseBlock 展示
 * - task_notification → tool 完成信息
 */
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'

/** 内部事件子类型，不创建 UI block */
const INTERNAL_SUBTYPES = new Set(['thinking_tokens', 'task_started', 'task_notification'])

export function handleSystemMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const seq = msg._seq as number | undefined
  const subtype = msg.subtype as string | undefined

  // 内部事件：不创建 UI block
  if (subtype && INTERNAL_SUBTYPES.has(subtype)) {
    return
  }

  if (subtype === 'notification' || subtype === 'status') {
    const text =
      (msg.message as string) || (msg.status as string) || (msg.text as string) || subtype
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'info',
      headline: text,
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
    })
    return
  }

  const headline = subtype ? `${msg.type}/${subtype}` : (msg.type as string)
  session.blocks.push({
    type: 'system',
    id: `sys:${seq!}`,
    variant: 'info',
    headline,
  })
}
