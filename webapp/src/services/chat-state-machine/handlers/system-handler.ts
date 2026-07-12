/**
 * system 消息处理器 — V4 seq-based IDs
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'

export function handleSystemMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const seq = msg._seq as number | undefined
  const subtype = msg.subtype as string | undefined

  if (subtype === 'notification' || subtype === 'status') {
    const text =
      (msg.message as string) || (msg.status as string) || (msg.text as string) || subtype
    session.blocks.push({
      type: 'system',
      id: `sys:${seq ?? '?'}`,
      variant: 'info',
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
      id: `sys:${seq ?? '?'}`,
      variant: 'info',
      headline: `会话初始化 · ${model} · ${cwd}`,
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  const headline = subtype ? `${msg.type}/${subtype}` : (msg.type as string)
  session.blocks.push({
    type: 'system',
    id: `sys:${seq ?? '?'}`,
    variant: 'info',
    headline,
    detail: JSON.stringify(msg, null, 2),
  })
}
