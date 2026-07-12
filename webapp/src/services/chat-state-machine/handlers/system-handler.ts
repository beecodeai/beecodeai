/**
 * system 消息处理器 — V4
 *
 * 所有 system / result / rate_limit_event / prompt_suggestion 等
 * 非核心消息统一转为 SystemBlock 展示。
 * notification/status 更新 session.statusText。
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'

export function handleSystemMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const subtype = msg.subtype as string | undefined
  const msgType = (msg.type as string) || 'system'

  // notification / status → SystemBlock
  if (subtype === 'notification' || subtype === 'status') {
    const text =
      (msg.message as string) || (msg.status as string) || (msg.text as string) || subtype
    session.blocks.push({
      type: 'system',
      id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      variant: 'info',
      headline: text,
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  // init → compact headline
  if (subtype === 'init') {
    const model = (msg.model as string) || 'unknown'
    const cwd = (msg.cwd as string) || ''
    session.blocks.push({
      type: 'system',
      id: `sys-${Date.now()}`,
      variant: 'info',
      headline: `会话初始化 · ${model} · ${cwd}`,
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  // Everything else → SystemBlock(info)
  const headline = subtype ? `${msgType}/${subtype}` : msgType
  session.blocks.push({
    type: 'system',
    id: `sys-${Date.now()}`,
    variant: 'info',
    headline,
    detail: JSON.stringify(msg, null, 2),
  })
}
